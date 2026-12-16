import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ErasureService } from "../src/index.ts";

/**
 * D-395 (JARVIS-030): erasure-planene dekket 87 av 128 tabeller, og `session_grants` blokkerte sletting av enhver sesjon med et grant.
 *  A. Sesjon med grant kan slettes (FK-kaskade) - uten at runtime-rollen får DELETE på session_grants.
 *  B. Dekningsvakt: hver tabell med `tenant_id` står i planen ELLER i en eksplisitt, begrunnet BASELINE. Baselinen kan bare krympe: en NY tabell uten
 *     registrering feiler, og en baseline-tabell som blir dekket må fjernes fra listen.
 */
const PLAN_SRC = fileURLToPath(new URL("../src/plan.ts", import.meta.url));
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-erasure-cov-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopEmbeddedPostgres = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_erasure_cov LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_erasure_cov");
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_erasure_cov", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stopEmbeddedPostgres?.();
}, 120_000);

describe("A: sesjon med enhets-grant kan slettes", () => {
  it("DELETE FROM sessions kaskaderer til session_grants (tidligere FK-brudd) - runtime-rollen har fortsatt ikke DELETE på session_grants", async () => {
    await adminPool.query(`
      INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-er', 'E', 'person');
      INSERT INTO people (person_id, display_name) VALUES ('p-er', 'E');
      INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('d-er', 't-er', 'p-er', 'pc');
      INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ('s-er', 't-er', 'p-er', 'web', 'd-er');
      INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at)
        VALUES ('g-er', 't-er', 'p-er', 'd-er', 's-er', 'personal', 'web', 'active', 'fp', now() + interval '1 hour');
    `);
    await expect(appPool.query("DELETE FROM session_grants")).rejects.toThrow(/permission denied/);
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', 't-er', true)");
      const deleted = await client.query("DELETE FROM sessions WHERE session_id = 's-er'");
      await client.query("COMMIT");
      expect(deleted.rowCount).toBe(1);
    } finally {
      client.release();
    }
    const left = await adminPool.query("SELECT count(*)::int AS n FROM session_grants WHERE session_id = 's-er'");
    expect((left.rows[0] as { n: number }).n).toBe(0);
  });

  it("ErasureService finnes og er bygget mot samme pool (sanity for dekningsvakten under)", () => {
    expect(typeof ErasureService).toBe("function");
  });
});

/**
 * Tabeller med `tenant_id` som erasure-planene IKKE refererer ennå. Hver gruppe har en begrunnelse. Baselinen er et GJELD-register (DEFERRED), ikke et
 * unntak: å legge til planregistrering for en tabell og fjerne den herfra er riktig retning.
 */
const BASELINE_REASON: Record<string, string> = {
  // APPEND_ONLY_EVIDENCE: revisjons-/bevistabeller (append-only eller replay-vern); sletting er en eierbeslutning om oppbevaring/juridisk grunnlag (JARVIS-074/030), ikke en teknisk lapp
  action_confirmations: "APPEND_ONLY_EVIDENCE",
  approvals: "APPEND_ONLY_EVIDENCE",
  audit_events: "APPEND_ONLY_EVIDENCE",
  // WP-EV18 (migrasjon 284, HF2 EV-18 del a): registeret over lærte evner. Alle fire tabellene er append-only (trigger; `jarvis_app` har kun SELECT og INSERT) og ligger i en hash-kjede per tenant: å slette en rad bryter kjeden
  // (`capability_registry_verify` og TypeScript-verifiseringen melder bruddet). PRESIS: tabellene er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`) -
  // dette er en oppføring i GJELDSREGISTERET, ikke en løsning. Ingen personopplysninger: aktør-referansen er et pseudonym (`user:<pseudonym>`/`service:<id>`), aldri et navn, og alle felt har låste formater (ingen fritekst).
  // Om aktør-refen skal pseudonymiseres ved sletting er en eierbeslutning sammen med `audit_events`; tabellene er tomme til noe kobler registeret (DORMANT).
  capability_registry_review_requests: "APPEND_ONLY_EVIDENCE",
  capability_registry_skills: "APPEND_ONLY_EVIDENCE",
  capability_registry_transitions: "APPEND_ONLY_EVIDENCE",
  capability_registry_versions: "APPEND_ONLY_EVIDENCE",
  cost_events: "APPEND_ONLY_EVIDENCE",
  connector_maintenance_log: "APPEND_ONLY_EVIDENCE",
  erasure_fingerprints: "APPEND_ONLY_EVIDENCE",
  erasure_requests: "APPEND_ONLY_EVIDENCE",
  events: "APPEND_ONLY_EVIDENCE",
  // WP-MC2 (HF3 MC-2, migrasjon 160): organisasjonens varige livssyklushistorikk er append-only (trigger) og har ingen sletteutførelse i MC-2. PRESIS: tabellen er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade
  // (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`; `actor_person_id` står i klartekst) - dette er en oppføring i GJELDSREGISTERET, ikke en løsning. Koblingen til `ErasureService` er en senere pakke (HF3 §13.4).
  org_lifecycle_events: "APPEND_ONLY_EVIDENCE",
  // WP-K (D-471, JARVIS-053, migrasjon 108): policy-journalen er append-only (ingen DELETE-grant for runtime; kun `prune_policy_decisions()` sletter, etter 90 dager) og inneholder kun metadata - samme kategori som `audit_events`/`tool_executions`.
  // PRESIS (review L3): tabellen er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade - dette er en oppføring i GJELDSREGISTERET, ikke en løsning. `tenant_id` har FK mot `tenants` UTEN `ON DELETE CASCADE`, så en hard
  // `DELETE FROM tenants` (admin-opprydding) må først slette tenantens `policy_decisions` som admin, og `person_id` står i klartekst til retensjonen (standard 90 dager, gulv 30) har ryddet raden. Om erasure skal pseudonymisere
  // `person_id` her er en eierbeslutning sammen med `audit_events` (JARVIS-030/074) - ikke tatt i WP-K, og tabellen er tom så lenge `JARVIS_POLICY_AUDIT_SINK` er AV.
  policy_decisions: "APPEND_ONLY_EVIDENCE",
  revoked_device_keys: "APPEND_ONLY_EVIDENCE",
  // WP-MC4a (HF3 MC-4 del a, migrasjon 163): historikken over endringer av `devices.trust_state` er append-only (trigger, også for admin) og inneholder kun faste koder, tilstander og en aktørreferanse (`person:<id>`/`system:<kilde>`), aldri innhold.
  // PRESIS: tabellen er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`; aktørreferansen står i klartekst) - dette er en oppføring i GJELDSREGISTERET, ikke en løsning.
  device_trust_events: "APPEND_ONLY_EVIDENCE",
  // WP-MC7 (HF3 MC-7, migrasjon 165): authority-policyene er versjonerte, uforanderlige rader (append-only trigger, også for admin) med et lukket, validert format (roller, tall, id-mønstre; aldri personinnhold) og en kort begrunnelse
  // (skannet for hemmeligheter). `created_by` bærer `person:<id>`/`system:<kilde>` i klartekst. PRESIS: tabellen er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`) -
  // dette er en oppføring i GJELDSREGISTERET, ikke en løsning: policyhistorikken er revisjonsbevis for hvilken policy som ga lov, og sletting er en eierbeslutning sammen med `audit_events`.
  authority_policies: "APPEND_ONLY_EVIDENCE",
  // WP-MC4b (HF3 MC-4 del b, migrasjon 167/168; DORMANT bak JARVIS_MC_COMPANY_LOCK / JARVIS_MC_RECOVERY): lock-policyene er versjonerte, uforanderlige rader (append-only trigger, også for admin; runtime har kun SELECT) i et lukket format; prompt-ledgeren er append-only
  // (kun faste koder, godkjenner-id, verktøy/handling og en SHA-256 av parametrene, aldri innhold); gjenopprettingsforespørslene og varslene er en tilstandsmaskin uten sletting (DELETE/TRUNCATE avvises av trigger, også for admin), og godkjenningene
  // og suksesjonsfullmaktene er uforanderlige rader. PRESIS: ingen av tabellene er dekket av en erasure-plan eller slettes av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`; person-id-er og `person:<id>`-referanser står i klartekst) -
  // dette er en oppføring i GJELDSREGISTERET, ikke en løsning: de er revisjonsbevis for hvem som kunne gjenopprette/overta og hvem som ble varslet, og sletting er en eierbeslutning sammen med `audit_events` (JARVIS-030/074).
  approval_prompt_events: "APPEND_ONLY_EVIDENCE",
  org_lock_policies: "APPEND_ONLY_EVIDENCE",
  recovery_requests: "APPEND_ONLY_EVIDENCE",
  recovery_notifications: "APPEND_ONLY_EVIDENCE",
  recovery_approvals: "APPEND_ONLY_EVIDENCE",
  succession_capabilities: "APPEND_ONLY_EVIDENCE",
  // WP-MC13a (HF3 MC-13 del a, migrasjon 164): sikkerhetshendelser og varsler er append-only evidens (trigger avviser UPDATE/DELETE/TRUNCATE også for administrator; et varsel kan kun gå gjennom tilstandsmaskinen open -> acknowledged -> resolved).
  // PRESIS: tabellene er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`; `actor_ref` er en pseudonym intern id i klartekst) - dette er en oppføring i GJELDSREGISTERET, ikke en løsning.
  // HF3 §12.4: tenantsletting skal ikke fjerne sikkerhetsbevis; pseudonymisering ved erasure er en åpen eierbeslutning sammen med `audit_events` (JARVIS-030/074). Tabellene er tomme så lenge `JARVIS_MC_SECEVENTS` er AV.
  security_alerts: "APPEND_ONLY_EVIDENCE",
  security_events: "APPEND_ONLY_EVIDENCE",
  // WP-MC5b (HF3 MC-5 del b, migrasjon 174): historikken over `secret_refs`-statusendringer er append-only (trigger, også for admin) og inneholder kun faste koder, statuser, en aktørreferanse (`person:<id>`/`system:<kilde>`) og en korrelasjons-id, aldri
  // verdi, lokator eller leverandørtekst. PRESIS: tabellen er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`; aktørreferansen står i klartekst) - dette er en oppføring i
  // GJELDSREGISTERET, ikke en løsning. Sletting av en tenant sammen med revisjonsbevis er en åpen eierbeslutning (sammen med `audit_events`).
  secret_ref_events: "APPEND_ONLY_EVIDENCE",
  // WP-MC6a (HF3 MC-6 del a, migrasjon 175/176): historikken over tilkoblingers statusendringer (`service_connection_events`) og provider-verifiseringers statusendringer (`provider_verification_events`) er append-only (trigger, også for admin og under replica) og
  // inneholder kun faste koder, statuser, en aktørreferanse (`person:<id>`/`system:<kilde>`) og en korrelasjons-id, aldri verdi, evidens-innhold eller leverandørtekst. PRESIS: tabellene er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har
  // FK mot `tenants` uten `ON DELETE CASCADE`; aktørreferansen står i klartekst) - dette er en oppføring i GJELDSREGISTERET, ikke en løsning. Sletting av en tenant sammen med revisjonsbevis er en åpen eierbeslutning (sammen med `audit_events`).
  service_connection_events: "APPEND_ONLY_EVIDENCE",
  provider_verification_events: "APPEND_ONLY_EVIDENCE",
  tool_executions: "APPEND_ONLY_EVIDENCE",
  // IDENTITY_SCAFFOLD: identitets-/strukturrader som følger tenant-/person-slettingen på høyere nivå (tenants/people), ikke en datainnholds-sletting per scope
  device_enrollment_tickets: "IDENTITY_SCAFFOLD",
  // WP-MC2 (migrasjon 160): tom, DORMANT organisasjonsstruktur (forretningsenheter; ingen kode skriver til den ennå) - følger tenant-slettingen som øvrige strukturrader.
  business_units: "IDENTITY_SCAFFOLD",
  devices: "IDENTITY_SCAFFOLD",
  // WP-MC4a (migrasjon 163): hva serveren vet om en enhet (korte, validerte versjons-/måteverdier, aldri fritekst). Raden har sammensatt FK til `devices` med `ON DELETE CASCADE` og følger dermed enheten/tenanten som øvrige strukturrader.
  device_posture_evidence: "IDENTITY_SCAFFOLD",
  // WP-MC4b (migrasjon 167): gjenopprettingskontaktene er KUN pekere (`secret_path`/`secret_key` til hemmelighetslageret; aldri et nummer, en adresse eller et token i databasen) og tilstandsmaskinen har ingen sletting (en erstattet kontakt blir `superseded`/`removed`);
  // suksesjons-aktiveringen og kustodiene er eierstyrt konfigurasjon (admin-/CLI-skriving, runtime har kun SELECT). Strukturrader som følger tenant-/personslettingen på høyere nivå. PRESIS: FK mot `tenants` uten `ON DELETE CASCADE`, så en hard sletting av en tenant krever at radene først fjernes. `recovery_contacts` har en trigger som avviser DELETE også for administrator (kun en bevisst `DISABLE TRIGGER` fjerner dem); `succession_tenants` og `succession_custodians` har ingen sletting-trigger (en administrator kan fjerne radene).
  recovery_contacts: "IDENTITY_SCAFFOLD",
  succession_tenants: "IDENTITY_SCAFFOLD",
  succession_custodians: "IDENTITY_SCAFFOLD",
  // WP-MC1a (migrasjon 170, HF3 MC-1a): koblingen (issuer, subject) -> person er identitetsstruktur (en pseudonym ekstern identifikator, ikke innhold). ON DELETE CASCADE mot `person_tenants` og `tenants` fjerner den når
  // medlemskapet/tenanten fjernes; en REVOKERT kobling er en tombstone (appen har ikke DELETE) som hindrer at en subject koples om til en annen person. Sletting per person er en eierbeslutning sammen med `people`/`person_tenants` (Q-forslag i runbooken).
  identity_provider_links: "IDENTITY_SCAFFOLD",
  memory_spaces: "IDENTITY_SCAFFOLD",
  // WP-MC5b (migrasjon 174): `secret_refs` er tenantens register over PEKERE til hvelvet (lokator, miljø, klasse, status; aldri en verdi) og følger tenant-slettingen som øvrige strukturrader. Raden slettes aldri av runtime (ingen DELETE-grant,
  // trigger avviser DELETE også for admin: avvikling er statusen `retired`), og hendelseshistorikken (FK) gjør at en hard `DELETE FROM tenants` først krever en bevisst admin-handling.
  secret_refs: "IDENTITY_SCAFFOLD",
  // WP-MC6a (migrasjon 175/176): `service_connections` er tenantens register over tilkoblinger (miljø, connector, modus, status, peker til et secret_ref, pseudonym label, omfang, datakasse, delegert person-id; aldri en verdi) og `provider_verifications` er
  // tenantens livssyklus for å godkjenne en provider (status, ugjennomsiktig evidensreferanse, sperreliste, frister). Begge følger tenant-slettingen som øvrige strukturrader. Radene slettes aldri av runtime (kun SELECT-grant; trigger avviser DELETE også for admin:
  // avvikling er statusen `retired`), og hendelseshistorikken (FK) gjør at en hard `DELETE FROM tenants` først krever en bevisst admin-handling. Den delegerte personen (`delegated_person_id`) er en intern id, ikke et navn; sletting per person er en eierbeslutning sammen med `people`/`person_tenants` (Q-forslag i runbooken).
  service_connections: "IDENTITY_SCAFFOLD",
  provider_verifications: "IDENTITY_SCAFFOLD",
  organizations: "IDENTITY_SCAFFOLD",
  person_tenants: "IDENTITY_SCAFFOLD",
  projects: "IDENTITY_SCAFFOLD",
  rooms: "IDENTITY_SCAFFOLD",
  sites: "IDENTITY_SCAFFOLD",
  brief_seen: "IDENTITY_SCAFFOLD",
  // CASCADED: slettes via FK-kaskade fra en tabell planen allerede sletter (074)
  session_grants: "CASCADED",
  // Q-44 (D-435, migrasjon 081): koblingstabellen fikk tenant_id; ON DELETE CASCADE fra incident_diagnoses (komposittnøkkel) fjerner lenkene når diagnosene slettes.
  incident_diagnosis_evidence: "CASCADED",
  // WP-E1 (JARVIS-068, migrasjon 096): varig overgangshistorikk. ON DELETE CASCADE fra incidents (komposittnøkkel) fjerner den når hendelsen slettes; en BEFORE DELETE-vakt
  // avviser direkte sletting så lenge hendelsen finnes (append-only), så erasure går via hendelsen - aldri ved å skrive om historikken.
  incident_transitions: "CASCADED",
  // CRM_CORE: Business Graph-kjernen (companies/leads/opportunities/...) - PRE-EKSISTERENDE gap fra UA-3 P0 (se plan.ts-kommentar, D-66)
  business_activities: "CRM_CORE",
  business_companies: "CRM_CORE",
  business_followups: "CRM_CORE",
  business_leads: "CRM_CORE",
  business_opportunities: "CRM_CORE",
  business_scores: "CRM_CORE",
  // OPERATIONAL: oppgave-/infra-/hendelsestilstand uten egen person-/space-nøkkel ennå
  deployments: "OPERATIONAL",
  incident_producer_runs: "OPERATIONAL",
  incident_repair_tasks: "OPERATIONAL",
  infra_executions: "OPERATIONAL",
  infra_recovery_actions: "OPERATIONAL",
  memory_sources: "OPERATIONAL",
  // WP-MC1a (migrasjon 171): kortlivet innloggingsforsøk (state/nonce/PKCE-verifier som hashes/engangsverdier, TTL 15 minutter, utløpte rader ryddes av `OidcAttemptStore`); inneholder ingen persondata eller innhold.
  oidc_login_attempts: "OPERATIONAL",
  // WP-MC4b fiks-runde 1 (migrasjon 167, A-L6): TELLER-LAGERET for recovery-forsøk er kortlivet og rydbart (sveipet sletter rader eldre enn 25 timer; tjenesten lagrer høyst `record_cap` rader per tenant og klasse i timen), og er IKKE bevis (revisjonen er sporet). Ingen persondata i klartekst:
  // `subject_ref` og `source_ref` er HMAC-SHA256 med en serverhemmelighet (aldri reverserbare fra databasen alene). `tenant_id` har `ON DELETE CASCADE`, så tenantsletting aldri blokkeres av tellere.
  recovery_attempts: "OPERATIONAL",
  situation_autonomy_policies: "OPERATIONAL",
  situation_notification_policies: "OPERATIONAL",
  // WP-G3 (D-465, migrasjon 134): ARBEIDSKØ for sletting av bildeobjekter (kun lagringsnøkler - ingen person-, bilde- eller hendelsesdata). BEVISST ikke i erasure-planen: å slette en gravstein
  // før objektet er bekreftet borte ville etterlatt et foreldreløst bilde. Raden fjernes av reaperen (modules/vision/src/snapshots.ts) først når StorageAdapter har bekreftet slettingen.
  vision_snapshot_tombstones: "OPERATIONAL",
  // WP-DX1a (migrasjon 250): konsumentmarkør for hendelsestransporten: posisjon (tx_id, seq) og feiltilstand per (tenant, konsument), ingen person- eller innholdsdata (feilklassen er et avgrenset navn, aldri en melding).
  // BEVISST ikke i erasure-planen: å slette en markør ville fått konsumenten til å spille av hele historikken på nytt, og `jarvis_app` har ingen DELETE-grant. `events` (nye kolonner `actor_ref`/`person_id` i klartekst) er allerede
  // APPEND_ONLY_EVIDENCE over: pseudonymisering ved sletting er en åpen eierbeslutning sammen med `audit_events`.
  event_consumer_cursors: "OPERATIONAL",
  tasks: "OPERATIONAL",
};

describe("B: dekningsvakt", () => {
  it("hver tenant-tabell er i erasure-planen eller i den begrunnede baselinen - baselinen kan bare krympe", async () => {
    const plan = await readFile(PLAN_SRC, "utf8");
    const { rows } = await adminPool.query(
      `SELECT DISTINCT c.table_name FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' ORDER BY 1`
    );
    const tenantTables = (rows as { table_name: string }[]).map((r) => r.table_name);
    expect(tenantTables.length).toBeGreaterThan(100);
    const covered = (t: string): boolean => new RegExp(`(?:["'\\s,(]|^)${t}(?:["'\\s,)]|$)`).test(plan);
    const uncovered = tenantTables.filter((t) => !covered(t));
    const baseline = Object.keys(BASELINE_REASON);
    expect(uncovered.filter((t) => !baseline.includes(t)), "NYE tabeller uten erasure-registrering - registrer dem i plan.ts (eller baseline med begrunnelse)").toEqual([]);
    expect(baseline.filter((t) => !uncovered.includes(t)), "baseline-tabeller som nå ER dekket - fjern dem fra BASELINE_REASON").toEqual([]);
  });
});
