import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ERASURE_RETAINED, ErasureService } from "../src/index.ts";
import { planScope } from "../src/plan.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * D-395 (JARVIS-030): erasure-planene dekket 87 av 128 tabeller, og `session_grants` blokkerte sletting av enhver sesjon med et grant.
 *  A. Sesjon med grant kan slettes (FK-kaskade) - uten at runtime-rollen får DELETE på session_grants.
 *  B. Dekningsvakt: hver tabell med `tenant_id` står i planen ELLER i en eksplisitt, begrunnet BASELINE. Baselinen kan bare krympe: en NY tabell uten
 *     registrering feiler, og en baseline-tabell som blir dekket må fjernes fra listen.
 *  C. (WP-H3 fiksrunde 1, review A-L2) «Beholdes»-katalogen (`ERASURE_RETAINED`) dekker HELE baselinen: hver baseline-tabell står ved navn i katalogen, er bevist kaskade-slettet (CASCADED, kontrollert mot databasen), eller
 *     hører til den ene, navngitte «ikke uttømmende»-gruppen for append-only bevistabeller.
 *  D. (WP-SECFIX24) Romvakt: hver romskopet tabell står i per-rom-planen (som tenant-omfanget og person-/kunnskapsgruppene kjører for HVERT rom, også rom uten `memory_spaces`-rad) eller i en begrunnet unntaksliste.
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
  approvals: "APPEND_ONLY_EVIDENCE",
  // WP-MC13b (migrasjon 180): kjede, sjekkpunkter og genesis er bevis for integriteten til `audit_events` og inneholder ingen innhold eller personreferanser.
  audit_chain_genesis: "APPEND_ONLY_EVIDENCE",
  audit_checkpoints: "APPEND_ONLY_EVIDENCE",
  audit_event_chain: "APPEND_ONLY_EVIDENCE",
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
  // WP-MC10 (HF3 MC-10 del a, migrasjon 178): org-budsjettene er versjonerte, uforanderlige rader (append-only trigger, også for admin) i et lukket format (tall, valutakode, leverandør, hovedkonto, periode, status; aldri personinnhold). `created_by`
  // bærer `person:<id>`/`system:<kilde>` i klartekst. PRESIS: tabellen er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`) - dette er en oppføring i GJELDSREGISTERET, ikke en
  // løsning: historikken er revisjonsbevis for hvilket tak som gjaldt da en betaling ble nektet, og sletting er en eierbeslutning sammen med `audit_events`.
  finance_budgets: "APPEND_ONLY_EVIDENCE",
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
  // WP-MC6b (migrasjon 182): organisasjonens AI-policy er en append-only revisjonshistorikk (hver endring en ny versjon; kun koder, leverandør-id, aktørreferanse og korrelasjons-id, aldri innhold). Runtime-rollen kan bare sette inn nekt-rader (eierens rute) og har verken UPDATE eller DELETE.
  // PRESIS: ikke dekket av noen erasure-plan og slettes ikke av en kaskade (FK mot `tenants` uten `ON DELETE CASCADE`; aktørreferansen i klartekst) - et GJELDSREGISTER-valg sammen med `audit_events`, ikke en løsning.
  org_model_policies: "APPEND_ONLY_EVIDENCE",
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
  // WP-MCE1 (HF4 MC-Empire del a, migrasjon 191): sikkerhetsnivået er virksomhetens egen strukturrad (kun lukkede nivå-/årsakskoder, digester og en aktørreferanse; aldri innhold) og følger tenanten. Historikken er append-only (trigger, også for admin).
  // PRESIS: tabellene er IKKE dekket av noen erasure-plan og slettes IKKE av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`; `actor` står i klartekst) - dette er en oppføring i GJELDSREGISTERET, ikke en løsning (samme kategori som `org_lifecycle_events`).
  entity_security_tiers: "IDENTITY_SCAFFOLD",
  entity_security_tier_events: "APPEND_ONLY_EVIDENCE",
  // WP-MCE2 (migrasjon 192): eierens empire-sammensetning i hjemtenanten (kun tenant-/person-id-er, tider og epoker; aldri innhold) er struktur som følger tenanten. PRESIS: ikke dekket av noen erasure-plan og slettes IKKE av en kaskade (FK mot `tenants` uten `ON DELETE CASCADE`;
  // `added_by`/`removed_by` står i klartekst) - en oppføring i GJELDSREGISTERET. Grant-postene kaskaderer fra sesjonsgrantene (se CASCADED under).
  empires: "IDENTITY_SCAFFOLD",
  empire_entities: "IDENTITY_SCAFFOLD",
  brief_seen: "IDENTITY_SCAFFOLD",
  // CASCADED: slettes via FK-kaskade fra en tabell planen allerede sletter (074)
  session_grants: "CASCADED",
  // WP-MCE2 (migrasjon 192): grant-posten følger sesjonsgrantet (ON DELETE CASCADE): slettes samtalen, slettes posten; et ukjent `jti` nektes alltid, så slettingen er fail closed.
  empire_sessions: "CASCADED",
  // Q-44 (D-435, migrasjon 081): koblingstabellen fikk tenant_id; ON DELETE CASCADE fra incident_diagnoses (komposittnøkkel) fjerner lenkene når diagnosene slettes.
  incident_diagnosis_evidence: "CASCADED",
  // WP-E1 (JARVIS-068, migrasjon 096): varig overgangshistorikk. ON DELETE CASCADE fra incidents (komposittnøkkel) fjerner den når hendelsen slettes; en BEFORE DELETE-vakt
  // avviser direkte sletting så lenge hendelsen finnes (append-only), så erasure går via hendelsen - aldri ved å skrive om historikken.
  incident_transitions: "CASCADED",
  // WP-DX3a (migrasjon 251): treff- og kantradene i diagnoseindeksen. ON DELETE CASCADE fra incidents (komposittnøkkel) fjerner dem når hendelsen slettes; en BEFORE DELETE-vakt avviser
  // direkte sletting så lenge hendelsen(e) finnes (append-only). Avtrykkene selv (`fault_fingerprints`) står i sletteplanen og slettes ETTER hendelsene.
  incident_fingerprint_matches: "CASCADED",
  incident_edges: "CASCADED",
  // WP-H3 fiksrunde 1 (review A-L2): tidligere feilmerket OPERATIONAL. `incident_repair_tasks.incident_id` har `ON DELETE CASCADE` mot `incidents`, og planen sletter `incidents`: lenkeraden (to id-er, intet eget innhold) forsvinner med hendelsen.
  // Beviset er DB-sjekken i blokk C (CASCADED = nøyaktig tabellene FK-kaskaden fjerner fra planlagte tabeller), ikke dette navnet.
  incident_repair_tasks: "CASCADED",
  // OPERATIONAL: oppgave-/infra-/hendelsestilstand uten egen person-/space-nøkkel ennå
  deployments: "OPERATIONAL",
  incident_producer_runs: "OPERATIONAL",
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
  // WP-H3 (HF1-rest, migrasjon 300): worker-registeret (ett hjerteslag per prosess og eier-tenant) og måletabellen (hjerteslag-bøtter og prosess-tellere) er ren DRIFTSTILSTAND: prosess-id (`worker-<hex>`/`api-<hex>`), rolle, bygg-merke, intervall, tidsstempler,
  // antall og diskmålinger (etikett og tall, aldri sti) - ingen person-, bilde- eller innholdsdata og ingen fritekst (formatsjekker i migrasjonen). Registeret rydder selv radene (7 og 8 døgn). PRESIS: tabellene er IKKE dekket av noen erasure-plan og slettes IKKE
  // av en kaskade (`tenant_id` har FK mot `tenants` uten `ON DELETE CASCADE`) - dette er en oppføring i GJELDSREGISTERET, ikke en løsning; de er tomme til en prosess startes med JARVIS_WORKER_REGISTRY=on (DORMANT).
  worker_measurements: "OPERATIONAL",
  worker_registry: "OPERATIONAL",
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

/**
 * WP-H3 fiksrunde 1 (review A-L2): sletteplanens «beholdes»-katalog (`ERASURE_RETAINED`) skulle ikke etterlate baseline-tabeller uten omtale (43 manglet, 22 uten noen omtale). Filhodet i `memory-data-plan.ts` lover «aldri stille utelatt»;
 * denne blokken GJØR det til en håndhevet egenskap: en NY baseline-tabell (f.eks. fra en annen pakke) feiler til den er nevnt, bevist kaskade-slettet eller hører til den navngitte, eksplisitt «ikke uttømmende» append-only-gruppen.
 * De fem gruppene under har HVER tabell med sin egen korte begrunnelse (navnet står i teksten).
 */
const NEW_RETAINED_GROUPS = ["identity_links_and_devices", "secret_pointers_and_recovery", "infra_and_deploy_journal", "owner_policies_and_markers", "short_lived_operational_state"] as const;

describe("C: beholdes-katalogen dekker hele baselinen - ingenting er stille utelatt", () => {
  const namedInRetained = (): Set<string> => new Set(ERASURE_RETAINED.flatMap((r) => r.tables));
  const tablesOf = (category: string): string[] => Object.entries(BASELINE_REASON).filter(([, c]) => c === category).map(([t]) => t).sort();

  /**
   * Tabellene planen faktisk sletter fra (slettekallene `run(client, mode, "<tabell>", ...)` i plan.ts) og tabellene en FK-kaskade fjerner fra dem (`ON DELETE CASCADE`, transitivt, lest fra `pg_constraint`).
   * Blokk B sin «dekket» er for vid til dette (den teller også omtale i kommentarer, f.eks. `tenants`), så kaskaden regnes fra de faktiske slettekallene.
   */
  async function plannedAndCascade(): Promise<{ planned: Set<string>; cascadeOnly: string[] }> {
    const plan = await readFile(PLAN_SRC, "utf8");
    const planned = new Set([...plan.matchAll(/run\(client, mode, "([a-z_0-9]+)"/g)].map((m) => m[1] as string));
    // uten disse ville vakten stille blitt tom hvis plan.ts fikk en annen kallestil
    expect(planned.size, "slettekallene i plan.ts ble ikke funnet - oppdater mønsteret i blokk C").toBeGreaterThan(100);
    for (const known of ["memory_items", "sessions", "incidents", "incident_diagnoses"]) expect(planned.has(known), `${known} skal være et slettekall i plan.ts`).toBe(true);
    const { rows } = await adminPool.query(
      `SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
         FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace AND n.nspname = 'public'
        WHERE c.contype = 'f' AND c.confdeltype = 'c'`
    );
    const clean = (s: string): string => s.replace(/^public\./, "").replace(/"/g, "");
    const edges = (rows as { child: string; parent: string }[]).map((r) => ({ child: clean(r.child), parent: clean(r.parent) }));
    const deleted = new Set(planned);
    for (let grew = true; grew; ) {
      grew = false;
      for (const e of edges) {
        if (deleted.has(e.parent) && !deleted.has(e.child)) {
          deleted.add(e.child);
          grew = true;
        }
      }
    }
    return { planned, cascadeOnly: [...deleted].filter((t) => !planned.has(t)).sort() };
  }

  it("hver baseline-tabell har en plass: ved navn i katalogen (identitet, drift, CRM), kaskade-slettet (CASCADED) eller i den navngitte «ikke uttømmende»-gruppen (append-only bevis)", () => {
    const named = namedInRetained();
    const unplaced = Object.entries(BASELINE_REASON).filter(([t, c]) => c !== "APPEND_ONLY_EVIDENCE" && c !== "CASCADED" && !named.has(t)).map(([t, c]) => `${t} (${c})`);
    expect(unplaced, "baseline-tabeller som verken står i ERASURE_RETAINED, er kaskade-slettet eller hører til append-only-gruppen - legg dem til med en kort, sann begrunnelse").toEqual([]);
  });

  it("append-only bevis: den navngitte «ikke uttømmende»-gruppen finnes og peker på baselinen, og runtime-rollen har ikke DELETE på noen av bevistabellene (kontrollert mot databasen)", async () => {
    const group = ERASURE_RETAINED.find((r) => r.id === "append_only_evidence");
    expect(group, "gruppen append_only_evidence mangler").toBeDefined();
    expect(group?.reason_no).toMatch(/ikke uttømmende/);
    expect(group?.doc).toContain("APPEND_ONLY_EVIDENCE");
    const appendOnly = tablesOf("APPEND_ONLY_EVIDENCE");
    for (const t of group?.tables ?? []) expect(appendOnly, `${t} står i append_only_evidence men er ikke APPEND_ONLY_EVIDENCE i baselinen`).toContain(t);
    const { rows } = await adminPool.query(
      "SELECT t.name AS table_name FROM unnest($1::text[]) AS t(name) WHERE has_table_privilege('jarvis_app', format('public.%I', t.name), 'DELETE') ORDER BY 1",
      [appendOnly]
    );
    expect((rows as { table_name: string }[]).map((r) => r.table_name), "append-only bevistabeller der runtime-rollen har DELETE (de er da ikke lenger append-only)").toEqual([]);
  });

  it("CASCADED i baselinen er NØYAKTIG tabellene FK-kaskaden fjerner fra planlagte tabeller (kontrollert mot databasen), og ingen av dem står som beholdt", async () => {
    const { cascadeOnly } = await plannedAndCascade();
    expect(cascadeOnly, "kaskade-slettede tabeller må være merket CASCADED i baselinen (ellers står de feilaktig som beholdt/operasjonelle), og CASCADED-merkede må faktisk kaskade-slettes").toEqual(tablesOf("CASCADED"));
    const named = namedInRetained();
    expect(cascadeOnly.filter((t) => named.has(t)), "kaskade-slettede tabeller som står som beholdt i katalogen").toEqual([]);
  });

  it("oppføringer som gjelder ALLE omfang nevner ingen tabell planen sletter fra eller kaskaden fjerner", async () => {
    const { planned, cascadeOnly } = await plannedAndCascade();
    const wrong: string[] = [];
    for (const r of ERASURE_RETAINED.filter((x) => x.scopes === undefined)) {
      for (const t of r.tables) if (planned.has(t) || cascadeOnly.includes(t)) wrong.push(`${r.id}: ${t}`);
    }
    expect(wrong, "tabeller katalogen sier beholdes i alle omfang, men som planen sletter eller kaskaden fjerner").toEqual([]);
  });

  it("de fem nye gruppene: hver tabell er en ekte baseline-tabell, har sin egen begrunnelse (navnet står i teksten som eget ord), og gruppene gjelder alle omfang", async () => {
    const { rows } = await adminPool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
    const real = new Set((rows as { table_name: string }[]).map((r) => r.table_name));
    let total = 0;
    for (const id of NEW_RETAINED_GROUPS) {
      const entry = ERASURE_RETAINED.find((r) => r.id === id);
      expect(entry, `gruppen ${id} mangler`).toBeDefined();
      expect(entry?.scopes, `${id} gjelder alle omfang`).toBeUndefined();
      for (const t of entry?.tables ?? []) {
        total += 1;
        expect(real.has(t), `${id}: ${t} er ikke en tabell`).toBe(true);
        expect(BASELINE_REASON[t], `${id}: ${t} står ikke i baselinen`).toBeDefined();
        expect(BASELINE_REASON[t], `${id}: ${t} er kaskade-slettet og kan ikke stå som beholdt`).not.toBe("CASCADED");
        expect(new RegExp(`(?:^|[^a-z_0-9])${t}(?:[^a-z_0-9]|$)`).test(entry?.reason_no ?? ""), `${id}: ${t} mangler egen begrunnelse i teksten`).toBe(true);
      }
    }
    // 21 tabeller manglet da H3 la til gruppene (den 22. er kaskade-slettet) + 2 fra WP-MC6a (`service_connections`, `provider_verifications`: tilkoblingsregisteret kom på `main` etter at H3 ble reviewet, og
    // d395-baselinen krever at de står i katalogen; de står under `secret_pointers_and_recovery`). Tallet er pinnet slik at en tabell som legges til eller forsvinner uten en bevisst føring feller testen.
    expect(total, "de fem gruppene dekker de 23 tabellene som tidligere manglet (21 fra H3 + 2 fra MC6a; den 24. er kaskade-slettet)").toBe(23);
  });
});

/**
 * Romskopede tabeller som IKKE står i per-rom-planen, hver med grunn. Listen kan bare krympe: en NY romskopet tabell (romkolonne eller rompolicy) feiler til den er registrert i `planMemorySpaceInContext` (da gjelder den alle rom, også uten
 * `memory_spaces`-rad) eller ført her. Denne vakten regner bare det planen faktisk går gjennom (blokk B regner også omtale i kommentarer).
 */
const ROOM_EXCEPTIONS: Record<string, string> = {
  events: "append-only hendelseslogg (rom er valgfritt); oppbevaring er en eierbeslutning",
  incident_edges: "kaskade fra incidents, som planen sletter",
  incident_fingerprint_matches: "kaskade fra incidents, som planen sletter",
  incident_transitions: "kaskade fra incidents, som planen sletter",
  memory_spaces: "romkatalogen selv: identitetsstruktur (ikke innhold) som beholdes ved slettingen",
  session_grants: "kaskade fra sessions, som planen sletter",
  situation_autonomy_policies: "eierkonfigurert policy, ikke hendelses- eller persondata",
  situation_notification_policies: "eierkonfigurert policy, ikke hendelses- eller persondata",
  vision_snapshot_tombstones: "arbeidskø for sletting av bildeobjekter (kun lagringsnøkler)"
};

describe("D: romvakt - ingen romskopet tabell er stille utenfor per-rom-planen", () => {
  async function planned(scope: ErasureScope): Promise<Set<string>> {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      const plan = await planScope(client, "count", scope);
      return new Set(Object.keys(plan.recordCounts));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  async function roomTables(): Promise<string[]> {
    const { rows } = await adminPool.query<{ t: string }>(
      `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND (EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attname IN ('memory_space_id', 'memory_space', 'space'))
               OR EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND coalesce(p.qual, '') || coalesce(p.with_check, '') LIKE '%jarvis.memory_spaces%'))
        ORDER BY 1`
    );
    return rows.map((r) => r.t);
  }

  it("hver romskopet tabell er i per-rom-planen eller i den begrunnede unntakslisten, og unntakene kan bare krympe", async () => {
    const rooms = await roomTables();
    expect(rooms.length).toBeGreaterThan(100);
    const perRoom = await planned({ type: "memory_space", tenant_id: "t-room-guard", memory_space_id: "personal" });
    const exceptions = Object.keys(ROOM_EXCEPTIONS);
    expect(rooms.filter((t) => !perRoom.has(t) && !exceptions.includes(t)), "NYE romskopede tabeller uten erasure - registrer dem i per-rom-planen (plan.ts) eller i ROOM_EXCEPTIONS med grunn").toEqual([]);
    expect(exceptions.filter((t) => perRoom.has(t)), "unntak som nå ER i per-rom-planen - fjern dem").toEqual([]);
    expect(exceptions.filter((t) => !rooms.includes(t)), "unntak som ikke (lenger) er romskopede tabeller - fjern dem").toEqual([]);
  });

  it("tenant-omfanget planlegger hele per-rom-planen for en tenant uten en eneste `memory_spaces`-rad", async () => {
    const perRoom = await planned({ type: "memory_space", tenant_id: "t-room-guard", memory_space_id: "personal" });
    const tenant = await planned({ type: "tenant", tenant_id: "t-room-guard" });
    expect([...perRoom].filter((t) => !tenant.has(t))).toEqual([]);
  });
});
