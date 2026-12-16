/**
 * WP-AUTH2a (K5/K6): DEKNINGSTABELLEN for deterministisk klasse C-behandling. ÉN stilling per klasse C-handling i produksjonsregisteret (alle flaggstyrte sett med flaggene PÅ): hva som er dekket av en adapter,
 * hva som har en egen full kjede fra før, hva som er eierens stopp-/kontrollhandlinger (aldri blokkerbare), og hva som er utsatt (`deferred`) - med KATEGORI og en konkret begrunnelse som WP-AUTH2b bygger videre på.
 * Ingen handling er «stille utelatt»: vakten `apps/api/test/wpauth2a-class-c-coverage.test.ts` feller en NY klasse C-handling som ikke har en stilling her (mønster: `part3-tool-manifest`), og runbooken
 * `docs/runbooks/WPAUTH2A_CLASS_C.md` har samme tabell (pinnet av en drift-test).
 *
 * STATUS
 *   covered         - en adapter er registrert (`class-c-adapters.ts` + domenemodulene); modus observe/enforce engasjerer pipelinen.
 *   existing_chain  - handlingen har ALLEREDE en full, egen kjede (fersk lesing, validator, etterbetingelse, step-up, journal); AUTH2a rører den ikke.
 *   owner_override  - eierens stopp-/kontrollhandling: skal aldri blokkeres/forsinkes av pipelinen (`isClassCOwnerOverride`); utelukket strukturelt.
 *   deferred        - ikke dekket; `category` + `reason` sier hvorfor og hva som trengs. internal_audited (WP-AUTH2b, `ClassCAuditProof` under manifestet): Jarvis' egen tilstand der tjenesten skriver revisjonsraden i SAMME transaksjon som endringen (strukturelt sjekket av en AST-vakt, ikke atferdsbevist), uten adapter.
 *
 * KATEGORIER (kun for `deferred`)
 *   no_live_write_transport - live-transporten støtter ikke skrivehandlingen (adapter ville vært død kode)
 *   effect_not_observable   - effekten kan ikke leses tilbake med eksisterende lesehandlinger (ville krevd en udokumentert leverandørantakelse)
 *   no_readback_action      - ingen eksisterende lesehandling gir readback av akkurat denne effekten
 *   async_effect            - effekten inntreffer etter at kallet returnerer (umiddelbar readback viser ikke sluttilstanden)
 *   sibling_of_covered      - (TOM etter WP-AUTH2b: alle 17 er `covered`) samme form som en dekket handling og med eksisterende lesehandling
 *   finance_owner_gated     - pengehandling bak eier-/step-up-port; leverandørsemantikk uverifisert mot dokumentasjon
 *   internal_registration   - Jarvis' egen tilstand/journal (JARVIS_CANONICAL) uten ekstern effekt. WP-AUTH2b: de med strukturelt sjekket revisjon i samme transaksjon er `internal_audited`; her står de uten slik sjekk (målt årsak per handling)
 */
import type { JsonValue } from "@jarvis/contracts";
import type { ToolDefinition } from "./gateway.ts";
import { isClassCOwnerOverride, isClassCReadAllowed, type ClassCAdapter, type ClassCMutation, type ClassCRead } from "./class-c-pipeline.ts";

export type ClassCCoverageStatus = "covered" | "existing_chain" | "owner_override" | "deferred" | "internal_audited";
export type ClassCDeferredCategory =
  | "no_live_write_transport" | "effect_not_observable" | "no_readback_action" | "async_effect" | "sibling_of_covered" | "finance_owner_gated" | "internal_registration";

export interface ClassCCoverageEntry {
  status: ClassCCoverageStatus;
  /** Påkrevd (og kun tillatt) for `deferred`. */
  category?: ClassCDeferredCategory;
  reason: string; audit_proof?: ClassCAuditProof; /* WP-AUTH2b: påkrevd (og kun tillatt) for `internal_audited` */
}

export const CLASS_C_COVERAGE: Readonly<Record<string, ClassCCoverageEntry>> = {
  "business.cancel_followup": { status: "deferred", category: "no_readback_action", reason: "Som `business.complete_followup` (AUTH2b-vurdering): `BusinessService.cancelFollowup` er `UPDATE ... WHERE status = 'open' RETURNING *` og det finnes ingen lesing av én oppfølging etter avlysning; krever den samme nye `business.get_followup`. Ikke bygget (Q-forslag)." },
  "business.close_lead": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/business/src/class-c-adapter-pipeline.ts`: `inspect_lead`, tjenestens konstanter; status = utfall, lukketidspunkt satt, lukkegrunn etter tjenestens regel (kun flagg i bevis); rollback = `update_lead_status` til forrige status." },
  "business.close_opportunity": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/business/src/class-c-adapter-pipeline.ts`: `inspect_opportunity`; stadium = utfall, lukketidspunkt satt, lukkegrunn og valgfri endelig verdi etter tjenestens regel; rollback = `update_opportunity_stage` tilbake." },
  "business.complete_followup": { status: "deferred", category: "no_readback_action", reason: "AUTH2b-vurdering: `BusinessService.completeFollowup` er `UPDATE ... WHERE status = 'open' RETURNING *` (en rad som alt er fullført/avlyst/ukjent gir stille `null`), og det finnes ingen lesing av én oppfølging (kun `list_overdue_followups`, som ikke viser fullførte). Krever en ny klasse A-lesehandling `business.get_followup` (service, transport og utvidelsesverktøy) og så en adapter; ikke bygget (Q-forslag)." },
  "business.defer_open_loop": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/business/src/class-c-adapter-open-loops.ts`: `business.read_open_loop`; kun åpne løkker (tjenesten gir ellers stille `null`), `due_at` lik oppgitt øyeblikk (kun når fristen har tidssone; uten tidssone er `due_at` `unobservable`: `unverified`, `coverage.complete=false`, kallet blokkeres ikke), status uendret; finansavledet løkke er `unobservable`; rollback = forrige frist." },
  "business.delete_lead": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/business/src/class-c-adapter-pipeline.ts`: «borte» uttrykkes uten grensesnittendring (`inspect_lead` gir `data: null`, forventning `absent`) + tjenestens bekreftelse; rollback manuell fra `business_change_log` (permanent sletting)." },
  "business.delete_opportunity": { status: "covered", reason: "AUTH2b, som `business.delete_lead` (`inspect_opportunity`; etterbetingelse «borte», `absent`); rollback manuell fra `business_change_log`." },
  "business.resolve_open_loop": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/business/src/class-c-adapter-open-loops.ts`: `business.read_open_loop`; status `resolved`, løsningsgrunn (kun flagg; hvilken som helst ikke-tom streng, som verktøyet) og utfall som oppgitt; ikke-åpen løkke blokkeres; finansavledet løkke er `unobservable`; rollback manuell (ikke reverserbar)." },
  "business.update_lead_status": { status: "covered", reason: "Domene-adapter i `modules/business/src/class-c-adapter.ts`: `inspect_lead`, tjenestens egne konstanter (`LEAD_STATUSES`/`LEAD_TERMINAL`); lukket-flagget følger terminal status; rollback = forrige status." },
  "business.update_opportunity_stage": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/business/src/class-c-adapter-pipeline.ts`: `inspect_opportunity`, tjenestens konstanter; `closed` følger terminalregelen, lukkegrunn nullstilles ved gjenåpning, valgfri verdi; rollback = forrige stadium (og verdi)." },
  "calendar.create_event": { status: "deferred", category: "no_live_write_transport", reason: "Live-transporten (`GoogleCalendarTransport`) støtter kun `read_events`/`list_events` og kaster `calendar_unsupported_action_create_event`: en adapter ville vært død kode. Krever først en skriveimplementasjon (connector-bygg, D-41): skrivescope (dokumentert for `events.insert`: `calendar`, `calendar.events`, `calendar.app.created` eller `calendar.events.owned`; WebSearch 2026-12-16) betyr nytt eier-samtykke, og idempotens krever en klientvalgt hendelses-ID; deretter en adapter med readback via `events.get`/`list_events`. Ikke bygget i AUTH2b (Q-forslag)." },
  "cloudflare.purge_cache": { status: "deferred", category: "no_readback_action", reason: "Cache-tilstand kan ikke leses og handlingen er ikke reverserbar (`reversible: false`); mål-autorisasjon (`parameterAuthorizer`) og step-up håndheves allerede av gatewayen. Ingen meningsfull før/etter-diff. AUTH2b-audit (WebSearch 2026-12-16): ingen status- eller lese-endepunkt for en purge er dokumentert (kun `POST /zones/{zone_id}/purge_cache`): effekten er uobserverbar, så ingen adapter er mulig før leverandøren dokumenterer en lesing." },
  "comms.authorize_account": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `CommsStore.authorizeAccount` skriver kontoraden i én transaksjon, men INGEN revisjonsrad (ingen `writeAudit` i comms-laget, vaktet): ikke `internal_audited`. Readback finnes (`list_accounts`): en ekte adapter er mulig, ikke bygget (Q-forslag)." },
  "comms.contacts_create": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/comms/src/class-c-adapter.ts`: readback `contacts_get` på returnert ressursnavn; kun NØKLEDE avtrykk (HMAC med per-prosess-nøkkel, `hmac_12`, ikke reproduserbare uten nøkkelen; aldri SHA-256 av personopplysninger) av navn/e-post/telefon/organisasjon (personvern); rollback = `comms.contacts_delete`." },
  "comms.contacts_sync": { status: "deferred", category: "no_readback_action", reason: "Samlet synkronisering (flere kontakter): ingen enkelt målpost å lese tilbake; resultatet er et antall. Krever en egen sammendragskontroll." },
  "comms.contacts_unlink": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: koblingen endres av identitetsgrafen (`conversation-graph`, `revokeLinksBySource`/`restoreLinksBySource`) uten revisjonsrad (ingen `writeAudit` der, vaktet): ikke `internal_audited`. Å fjerne en kobling er en innstramming: en adapter må aldri kunne blokkere den (A-I2). Ikke bygget." },
  "comms.contacts_update": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/comms/src/class-c-adapter.ts`: `contacts_get` før og etter, etag-sjekk i preflight, oppgitte felt har oppgitt NØKLET avtrykk (HMAC, per prosess) og øvrige felt er uendret; endres bare navnet er `contact.name` `unobservable` (Google beregner visningsnavnet: verdikt `unverified`, `coverage.complete=false`); rollback manuell (forrige verdier lagres ikke)." },
  "comms.decide_contact_conflict": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `CommsStore.decideContactConflict` skriver avgjørelsen uten revisjonsrad (ingen `writeAudit` i comms-laget, vaktet): ikke `internal_audited`. Readback finnes (`list_contact_conflicts`): en ekte adapter er mulig, ikke bygget (Q-forslag)." },
  "comms.edit_message": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/comms/src/class-c-adapter.ts`: `check_message_target` (allerede `preflight_action`) før og etter; meldingen finnes og leverandøren bekreftet redigeringen av målet. SVAK readback (B-I4): kun eksistens + leverandørens eget ack, ingen uavhengig bekreftelse av at redigeringen traff; teksten kan ikke leses tilbake (`unobservable: message_text`, `coverage.complete=false`); `covered` betyr her svakere enn navnet antyder; rollback manuell." },
  "comms.meeting_confirm_participant": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `MeetingService.confirmParticipant` skriver uten revisjonsrad (ingen `writeAudit` i comms-laget, vaktet): ikke `internal_audited`. Readback finnes (`meeting_get`): en ekte adapter er mulig, ikke bygget (Q-forslag)." },
  "comms.meeting_decide_commitment": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `MeetingService.decide` skriver avgjørelsen uten revisjonsrad (ingen `writeAudit` i comms-laget, vaktet): ikke `internal_audited`. Readback finnes (`meeting_commitments`): en ekte adapter er mulig, ikke bygget (Q-forslag)." },
  "comms.meeting_ingest_text": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `MeetingService.ingestText` behandler møtetekst til forslag uten revisjonsrad (ingen `writeAudit` i comms-laget, vaktet): ikke `internal_audited`. Readback (`meeting_get`) er fritekstavledet: en adapter må kun sammenligne antall/avtrykk. Ikke bygget (Q-forslag)." },
  "comms.revoke_account": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "contract.set_status": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/agreements/src/class-c-adapter.ts` (felles `statusMachineAdapter`): kontraktens egen tilstandsmaskin og `contract.get_contract`; ulovlig overgang blokkeres FØR skriving; rollback = forrige status når overgangen tilbake er lovlig." },
  "discord.notify": { status: "deferred", category: "no_readback_action", reason: "Utgående melding uten lesing av levert melding (som `slack.notify`). AUTH2b-audit (WebSearch 2026-12-16): hent-kanalmelding krever botrettighetene VIEW_CHANNEL og READ_MESSAGE_HISTORY. Ikke bygget (Q-forslag)." },
  "drive.create_file": { status: "covered", reason: "Adapter i `class-c-adapter-drive.ts`: forelder (`get_metadata`), readback av den opprettede filen; rollback = `drive.trash`." },
  "drive.create_folder": { status: "covered", reason: "AUTH2b, adapter i `class-c-adapter-drive.ts`: som `drive.create_file` (forelder via `get_metadata`, readback på returnert ID), pluss at resultatet er en mappe; rollback = `drive.trash` (innholdet følger med)." },
  "drive.move": { status: "covered", reason: "Adapter i `class-c-adapter-drive.ts`: målmappen er en mappe; `parents` er nøyaktig målmappen; rollback = `drive.move` tilbake (kun én forelder)." },
  "drive.rename": { status: "covered", reason: "Adapter i `class-c-adapter-drive.ts`: navn endret, papirkurv/foreldre uendret; rollback = `drive.rename` tilbake." },
  "drive.trash": { status: "covered", reason: "Adapter i `class-c-adapter-drive.ts`: `trashed` sann, navn/foreldre uendret; rollback = `drive.untrash` (AUTH2b: ferdig kall, registrert når pipelinen er på)." },
  "drive.update_content": { status: "covered", reason: "Adapter i `class-c-adapter-drive.ts`: revisjons-ID endret og lik transportens svar; uten revisjons-ID er effekten `unobservable` (unverified); rollback manuell (revisjonshistorikk)." },
  "executive.freeze_connector": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "executive.pause_domain": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "executive.record_evolution_decision": { status: "internal_audited", reason: "AUTH2b (A-I2, ingen adapter by design): registrerer kun eierens avgjørelse; revisjonsraden ER effekten (`audit_is_effect`: vakten krever ingen annen endring) og skrives i SAMME transaksjon som låsen og ledger-lesingen (strukturelt sjekket av AST-vakten, ikke atferdsbevist). Step-up håndheves; aldri blokkerbar av en adapter.", audit_proof: { file: "apps/api/src/evolution-decisions.ts", scope: "createEvolutionDecisionRecorder", method: "record", audit_is_effect: true } },
  "executive.restore_credential": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "executive.resume_domain": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "executive.revoke_autonomy_binding": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "executive.revoke_credential": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "executive.revoke_device": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "executive.unfreeze_connector": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "finance_neonomics.revoke_consent": { status: "deferred", category: "finance_owner_gated", reason: "Tilbakekall av banksamtykke (eier-/step-up-port; A-I2: innstramming, aldri blokkerbar). AUTH2b: IKKE bygget og ingen leverandørkontakt (HARD_EXTERNAL_BLOCKER: pengedomene krever eierens beslutning). `get_consent` finnes; leverandørens tilstand etter tilbakekall er NOT VERIFIED mot dokumentasjon." },
  "finance_vipps.cancel_payment": { status: "deferred", category: "finance_owner_gated", reason: "Pengehandling bak eier-/step-up-port. AUTH2b: IKKE bygget og ingen leverandørkontakt (HARD_EXTERNAL_BLOCKER: betaling/kontrakt). Leverandørtilstanden leses via finansmodulen (`get_capture`/`refresh_payment_state`), men hva en avbrutt betaling viser er NOT VERIFIED mot dokumentasjon." },
  "finance_wallester.activate_card": { status: "deferred", category: "finance_owner_gated", reason: "Kortaktivering (pengedomene). AUTH2b: IKKE bygget og ingen leverandørkontakt (HARD_EXTERNAL_BLOCKER). `get_card` finnes; tilstandsnavnene er NOT VERIFIED mot dokumentasjon." },
  "finance_wallester.close_card": { status: "deferred", category: "finance_owner_gated", reason: "Kortlukking (`reversible: false`). AUTH2b: IKKE bygget og ingen leverandørkontakt (HARD_EXTERNAL_BLOCKER). `get_card` finnes; handlingen er irreversibel og tilstandsnavnene er NOT VERIFIED mot dokumentasjon." },
  "finance_wallester.submit_card": { status: "deferred", category: "finance_owner_gated", reason: "Kortbestilling (betaling, `reversible: false`). AUTH2b: IKKE bygget og ingen leverandørkontakt (HARD_EXTERNAL_BLOCKER: betaling). Readback via `get_card` finnes, men leverandørens tilstandsforløp er NOT VERIFIED mot dokumentasjon." },
  "finance_wallester.unfreeze_card": { status: "deferred", category: "finance_owner_gated", reason: "Opphev kortfrys (pengedomene; A-I2: ikke på eierens stoppliste, bevisst ingen adapter). AUTH2b: IKKE bygget og ingen leverandørkontakt (HARD_EXTERNAL_BLOCKER). `get_card` finnes; tilstandsnavnene er NOT VERIFIED." },
  "finance_wallester.update_spend_policy": { status: "deferred", category: "finance_owner_gated", reason: "Endrer forbruksgrenser (pengedomene). AUTH2b: IKKE bygget og ingen leverandørkontakt (HARD_EXTERNAL_BLOCKER). `get_spend_policy` finnes og er det naturlige readback; felttolkningen er NOT VERIFIED mot dokumentasjon." },
  "github.cancel_workflow_run": { status: "deferred", category: "async_effect", reason: "Asynkron avbrytelse (`get_workflow_run` viser fortsatt `in_progress` en stund). Krever pollestrategi med frist eller akseptert `unverified`-semantikk." },
  "github.comment_on_issue": { status: "covered", reason: "AUTH2b, adapter i `class-c-adapter-github.ts` med den nye lesehandlingen `github.get_issue_comment` (klasse A, `class-c-extension-tools.ts`): kommentaren finnes på returnert id og riktig issue/PR; teksten leses aldri tilbake (kun avtrykk i bevis, `unobservable: body`); rollback manuell (en slett-handling for kommentarer er ikke bygget: DEFERRED. Leverandøren tilbyr den og eieren skal ha den (D-41); klasse D styrer HVORDAN den bygges, ikke OM, så det er IKKE et D-41-unntak. Q-forslag C)." },
  "github.create_pr": { status: "covered", reason: "Adapter i `class-c-adapter-github.ts`: head/base-branch (`get_branch`), åpne PR-er (`list_pull_requests`), readback `get_pull_request`; rollback = lukk PR (`github.update_pr`)." },
  "github.dispatch_workflow": { status: "deferred", category: "async_effect", reason: "AUTH2b-audit: GitHub dokumenterer nå `return_run_details` (changelog 2026-02-19; WebSearch 2026-12-16, siden ikke lest direkte): med den svarer kallet med `workflow_run_id`, så kjøringen kan identifiseres (uten den gir kallet ingen kjøre-ID, 204). Krever en transportendring som KUN gjelder i enforce-konteksten (ellers endres flagg-AV-atferden), `get_workflow_run` som readback og `async_effect`-semantikk (kjøringen er `queued`). Ikke bygget (Q-forslag)." },
  "github.rerun_workflow_run": { status: "deferred", category: "async_effect", reason: "Effekten er asynkron: kjøringen starter etter at kallet returnerer, så en umiddelbar readback (`get_workflow_run`) viser ikke sluttilstanden. Krever en vente-/pollestrategi med frist (egen designbeslutning)." },
  "google_veo.generate_video": { status: "deferred", category: "async_effect", reason: "Betalt, asynkron videogenerering uten eksisterende lesing av jobbstatus." },
  "growth.conclude_experiment": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/growth/src/class-c-adapter-experiment.ts`: `growth.get_experiment_report`; utfallsraden (returnert `outcome_id`) finnes med oppgitt dom, eksperimentets status følger dommen (vinner/ingen vinner = concluded, avbrutt = abandoned); fritekst leses aldri tilbake; rollback manuell." },
  "growth.set_campaign_status": { status: "covered", reason: "Domene-adapter i `modules/growth/src/class-c-adapter.ts`: bruker den ekte tilstandsmaskinen (`canTransitionCampaign`) og `growth.get_campaign`; rollback = forrige status når tilstandsmaskinen tillater det." },
  "growth.set_experiment_status": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/growth/src/class-c-adapter-experiment.ts`: `growth.get_experiment` + tilstandsmaskinen `EXPERIMENT_TRANSITIONS`; ulovlig overgang blokkeres FØR skriving; rollback = forrige status når overgangen tilbake er lovlig." },
  "growth_ga4.create_key_event": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_gbp.update_location_hours": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_googleads.add_keywords": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_googleads.create_responsive_search_ad": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_googleads.enable_keyword": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_googleads.pause_ad": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_googleads.pause_ad_group": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_googleads.pause_campaign": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_googleads.pause_keyword": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_linkedin.pause_campaign": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_metaads.create_ad": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_metaads.pause_ad": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_metaads.pause_ad_set": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_metaads.pause_campaign": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_searchconsole.register_sitemap": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "growth_tiktok.pause_campaign": { status: "existing_chain", reason: "WP-D3-kjeden (`modules/growth/src/write/tool-factory.ts` `buildGrowthToolDefinitions`): fersk tilstandslesing (`preflight_action`), målvalidering, `preflight_validator`, `postcondition_predicate`, step-up og skrivejournal; transporten verifiserer og gir `outcome_unknown` ved avvik. Ikke berørt av AUTH2a." },
  "higgsfield.generate_video": { status: "deferred", category: "async_effect", reason: "Betalt, asynkron videogenerering uten eksisterende lesing av jobbstatus." },
  "kling.generate_video": { status: "deferred", category: "async_effect", reason: "Betalt, asynkron videogenerering uten eksisterende lesing av jobbstatus." },
  "make.run_scenario": { status: "deferred", category: "async_effect", reason: "Starter en kjøring hos leverandøren (asynkron, ikke-idempotent); ingen eksisterende lesing av kjøringsstatus. AUTH2b-audit (WebSearch 2026-12-16): med `responsive: false` svarer leverandøren med `executionId`, og status kan leses via `GET /scenarios/{id}/executions/{executionId}` (eller logs-endepunktet; forskjellen er ikke dokumentert): en adapter er mulig, men transporten og en lesehandling mangler. Ikke bygget (Q-forslag)." },
  "n8n.activate_workflow": { status: "deferred", category: "no_readback_action", reason: "Eneste lesing er `list_workflows`, som returnerer leverandørens rå kropp (ikke normalisert i repoet): en adapter ville bygge på en uverifisert responsform. Krever en normalisert `get_workflow`. AUTH2b-audit (WebSearch 2026-12-16): n8n markerer `POST /workflows/{id}/activate` som utfaset til fordel for `/publish`, og feltet `active` som utfaset til fordel for `activeVersionId` (scopes `workflow:activate`/`workflow:read`): API-et er i overgang, så en readback ville bygge på et utfaset felt. Ikke bygget (Q-forslag)." },
  "n8n.deactivate_workflow": { status: "deferred", category: "no_readback_action", reason: "Som `n8n.activate_workflow`: kun `list_workflows` med rå leverandørform finnes som lesing, ingen normalisert `get_workflow`; samme utfasing (`active` til `activeVersionId`). Ikke bygget (Q-forslag)." },
  "openai_images.generate_image": { status: "deferred", category: "async_effect", reason: "Betalt generering; resultatet er en leverandørjobb uten eksisterende lesing av status. Pengeeffekt: avgjøres sammen med AUTH2b og økonomikjeden." },
  "operations.escalate_task": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/operations/src/class-c-adapter.ts`: `operations.get_task`; nivået øker med nøyaktig én, `escalated_at` settes; eskalering er ikke reverserbar (`reversible: false`) så rollback er manuell." },
  "operations.set_status": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/operations/src/class-c-adapter.ts` (felles `statusMachineAdapter`): `operations.get_task` og oppgavens tilstandsmaskin; lukketidspunkt følger done/cancelled; rollback = forrige status. Leverandørstatus (`get_vendor`) er ikke dekket her." },
  "owner_controls.freeze_connector": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "owner_controls.restore_credential": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "owner_controls.revoke_credential": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "owner_controls.revoke_device": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "owner_controls.set_connector_credential": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "owner_controls.unfreeze_connector": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "product.set_status": { status: "covered", reason: "AUTH2b, domene-adapter i `modules/product/src/class-c-adapter.ts` (felles `statusMachineAdapter`): `product.get_item` og produktets tilstandsmaskin; lukketidspunkt følger shipped/declined/closed; rollback = forrige status når overgangen tilbake er lovlig." },
  "runway.generate_video": { status: "deferred", category: "async_effect", reason: "Betalt, asynkron videogenerering uten eksisterende lesing av jobbstatus." },
  "situations.clear_autonomy_policy": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `SituationEngine.clearAutonomyPolicyScopes` fjerner bindinger uten revisjonsrad i samme transaksjon (vaktet): ikke `internal_audited`. Det er en INNSTRAMMING (tilbakekall): en adapter må aldri kunne blokkere den (A-I2). `list_autonomy_policies` finnes; ikke bygget." },
  "situations.pause_all": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "situations.pause_domain": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "situations.release_stuck_act_claim": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `SituationEngine.releaseStuckActClaim` frigir reservasjonen i en transaksjon uten revisjonsrad der (vaktet): ikke `internal_audited`; eier-/scope-vakt finnes. Ingen ekstern effekt og ingen lesehandling for én reservasjon. Ikke bygget." },
  "situations.remove_subscription": { status: "internal_audited", reason: "AUTH2b: Jarvis' eget abonnementsregister; `SubscriptionRegistry.remove` sletter raden OG skriver revisjonsraden i SAMME transaksjon (via `audit`-hjelperen, strukturelt sjekket av AST-vakten, ikke atferdsbevist). Ingen adapter by design.", audit_proof: { file: "modules/situations/src/subscriptions.ts", scope: "SubscriptionRegistry", method: "remove" } },
  "situations.reset_rule_tuning": { status: "internal_audited", reason: "AUTH2b (A-I2, ingen adapter by design: en blokkerende adapter ville gjort tilbakestillingen betinget): `FeedbackService.resetTuning` sletter tilpasningen og/eller forbruker ventende stemmer OG skriver revisjonsraden i SAMME transaksjon (fiksrunde 1, F5: ubetinget når noe ble endret, med `removed` og `consumed_votes`; en ren no-op uten rad og uten stemmer skriver ingenting), strukturelt sjekket av AST-vakten (ikke atferdsbevist; databasetestene dekker atferden).", audit_proof: { file: "modules/situations/src/tuning.ts", scope: "FeedbackService", method: "resetTuning" } },
  "situations.set_autonomy_policy": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `SituationEngine.setAutonomyPolicy` har egen eier-vakt (WP-G4b) og returnerer raden, men skriver INGEN revisjonsrad i samme transaksjon (vaktet): ikke `internal_audited`. `list_autonomy_policies` finnes: en adapter er mulig, ikke bygget (Q-forslag)." },
  "situations.set_critical_quiet_bypass": { status: "internal_audited", reason: "AUTH2b: Jarvis' egen varslingspolicy; `SituationEngine.setCriticalQuietBypass` skriver policyraden OG revisjonsraden i SAMME transaksjon (WP-G4 B-MEDIUM-5), strukturelt sjekket av AST-vakten (ikke atferdsbevist). Ingen adapter by design.", audit_proof: { file: "modules/situations/src/service.ts", scope: "SituationEngine", method: "setCriticalQuietBypass" } },
  "situations.set_notification_policy": { status: "deferred", category: "internal_registration", reason: "AUTH2b-kartlegging: `SituationEngine.setNotificationPolicy` skriver policyraden uten revisjonsrad i samme transaksjon (vaktet; i motsetning til `set_critical_quiet_bypass`): ikke `internal_audited`. `get_notification_policy` finnes: en adapter er mulig, ikke bygget (Q-forslag)." },
  "situations.set_subscription_enabled": { status: "internal_audited", reason: "AUTH2b: Jarvis' eget abonnementsregister; `SubscriptionRegistry.setEnabled` endrer raden OG skriver revisjonsraden i SAMME transaksjon (via `audit`-hjelperen, strukturelt sjekket av AST-vakten, ikke atferdsbevist). Ingen adapter by design.", audit_proof: { file: "modules/situations/src/subscriptions.ts", scope: "SubscriptionRegistry", method: "setEnabled" } },
  "situations.subscribe": { status: "internal_audited", reason: "AUTH2b: Jarvis' eget abonnementsregister; `SubscriptionRegistry.subscribe` skriver raden OG revisjonsraden i SAMME transaksjon (via `audit`-hjelperen, strukturelt sjekket av AST-vakten, ikke atferdsbevist): aldri et abonnement uten revisjon. Ingen adapter by design.", audit_proof: { file: "modules/situations/src/subscriptions.ts", scope: "SubscriptionRegistry", method: "subscribe" } },
  "situations.unpause_all": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "situations.unpause_domain": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før." },
  "slack.notify": { status: "deferred", category: "no_readback_action", reason: "Utgående melding: ingen eksisterende lesing av levert melding (`comms.get_message` finnes bare i comms-flaten). Mottaker-/avmeldingsvakt finnes (`guardLegacyNotifyTransport`). Krever lesehandling mot meldings-ID. AUTH2b-audit (WebSearch 2026-12-16): en enkelt melding kan leses med `conversations.history` (`latest` + `inclusive=true` + `limit=1`), men det krever historikk-scopes (`channels:history`/`groups:history`/`im:history`/`mpim:history`) utover `chat:write`: nytt eier-samtykke (D-41-hull). Ikke bygget (Q-forslag)." },
  "support.reply": { status: "deferred", category: "no_readback_action", reason: "Svaret sendes via nøstet `email.send` (klasse D `outbound_message` med egen kjede og varsling); `support.get_ticket` viser ikke sendt melding. Dekkes av klasse D-kjeden for selve utsendelsen." },
  "telnyx.notify": { status: "deferred", category: "no_readback_action", reason: "Utgående, betalt SMS uten lesing av levert melding (som `twilio.notify`). Telnyx sin lesing er NOT VERIFIED (ingen offisiell dokumentasjon funnet i AUTH2b-audit 2026-12-16). Ikke bygget (Q-forslag)." },
  "twilio.notify": { status: "deferred", category: "no_readback_action", reason: "Utgående, betalt SMS uten lesing av levert melding; mottaker valideres i transporten (E.164). Krever lesehandling mot meldings-SID. AUTH2b-audit (WebSearch 2026-12-16): Twilio har en hente-melding-ressurs på SID, men statusen går asynkront (`queued`/`sent`/`delivered`; statusvarsler er den dokumenterte sporingsmåten): en adapter kan bare bekrefte at meldingen er akseptert, ikke levert. Ikke bygget (Q-forslag)." },
  "vercel.promote_deployment": { status: "deferred", category: "effect_not_observable", reason: "Ingen eksisterende lesing viser hvilken deployment som er produksjon (`read_deployment` gir deploymentens `target`, ikke alias-/produksjonspekeren). Å påstå verifisering ville vært en udokumentert leverandørantakelse. AUTH2b-audit (WebSearch av offisiell dokumentasjon 2026-12-16, siden ikke lest direkte): promote er `POST /v10/projects/{projectId}/promote/{deploymentId}` (tomt svar), og effekten er asynkron: dokumentasjonen sporer den via deploymentens `readySubstate` (`PROMOTED`) og anbefaler webhooken `deployment.promoted` fremfor polling; `read_deployment` normaliserer ikke `readySubstate` i dag. Krever utvidet lesing, en pollestrategi og håndtering av rolling releases (egen design; Q-forslag). Ikke bygget." },
  "vercel.rollback_deployment": { status: "deferred", category: "effect_not_observable", reason: "Som `vercel.promote_deployment`: produksjonspekeren kan ikke leses med eksisterende handlinger, så det som skal bekreftes (hvilken deployment som nå er produksjon) er uobserverbart. Krever ny lesehandling." },
  "vercel.upsert_env": { status: "covered", reason: "AUTH2b, adapter i `class-c-adapter-vercel.ts` (kun `list_env`): nøkkelen finnes og dekker de ønskede målene, lagringstypen følger `sensitive`-parameteren (`type_class`: plain eller protected), `updated_at` flyttet seg når nøkkelen fantes fra før, alle andre nøkler uendret (antall + avtrykk); VERDIEN kan aldri leses tilbake (`unobservable: value`, `coverage.complete=false`: verifisert betyr IKKE at verdien er riktig); typenavnene og `updated_at`-semantikken er NOT VERIFIED mot Vercels dokumentasjon; rollback manuell." },
  "whatsapp.notify": { status: "deferred", category: "no_readback_action", reason: "Utgående melding uten lesing av levert melding (som `twilio.notify`). AUTH2b-audit (WebSearch 2026-12-16): WhatsApp Cloud API sporer status via webhooks (WAMID); en hente-melding-lesing er NOT VERIFIED. Ikke bygget (Q-forslag)." },
  "executive.revoke_all_devices": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før. WP-MC4a: «logg ut alle enheter», kun med JARVIS_MC_DEVICE_TRUST=observe eller enforce." },
  "owner_controls.revoke_all_devices": { status: "owner_override", reason: "Eierens stopp-/kontrollhandling (pause, frys, tilbakekall): skal ALDRI kunne blokkeres eller forsinkes av en preflight/etterkontroll. Utelukket strukturelt (`class_c_adapter_forbidden`, `begin()` gir ingen kjøring); handlingen kjører som før. WP-MC4a: «logg ut alle enheter», kun med JARVIS_MC_DEVICE_TRUST=observe eller enforce." },
  "drive.untrash": { status: "covered", reason: "AUTH2b (D-41), ny handling i `class-c-extension-tools.ts` (registrert kun når pipelinen er på) og adapter i `class-c-adapter-drive.ts`: `get_metadata` før/etter; `trashed` usann, navn/foreldre uendret; ikke-slettet mål er en idempotent no-op; rollback = `drive.trash`." }
};

/**
 * WP-AUTH2b: STRUKTURSJEKK for `internal_audited` (fiksrunde 1: «strukturelt sjekket», ikke «bevist»). Handlingen endrer kun Jarvis' egen tilstand (JARVIS_CANONICAL) og tjenesten skal skrive revisjonsraden (`writeAudit`) i SAMME transaksjon
 * som endringen (via transaksjonsklienten, awaited): da finnes aldri en endring uten revisjon eller en revisjon uten endring, og revisjonsraden ER readback - en adapter med ekstern lesing tilfører ingenting.
 * `apps/api/test/wpauth2b-internal-audit-guard.test.ts` sjekker FORMEN i den faktiske koden (TypeScript-AST): `file` er relativ til repo-roten, `scope` er klassen/fabrikkfunksjonen på toppnivå og `method` metoden. Vakten ser kun på det som kjører
 * ubetinget på toppnivå i transaksjonsfunksjonen og krever både revisjonen og minst én annen awaited endring (`INSERT`/`UPDATE`/`DELETE`/`MERGE`/`TRUNCATE`) med SAMME klient. Den beviser IKKE at endringen skjer, at SQL-en treffer riktig rad, eller at hver kodevei
 * skriver revisjon (et tidlig `return`/`throw` i en `if` før revisjonen godtas); det er databasetestene per tjeneste sitt ansvar. En handling uten sjekk kan ikke stå som `internal_audited`; en handling som har mistet sjekken feller vakten.
 */
export interface ClassCAuditProof {
  file: string;
  scope: string;
  method: string;
  /** Revisjonsraden ER effekten (handlingen endrer ingen annen tilstand): vakten krever da ingen annen endring. Kun `executive.record_evolution_decision` (pinnet av vakten). */
  audit_is_effect?: true;
}

/** Har handlingen en egen, full kjede som gjør klasse C-pipelinen overflødig (WP-D3-mønsteret: fersk lesing + validator + etterbetingelse + step-up)? */
export function hasOwnFullChain(def: Pick<ToolDefinition, "preflight_action" | "preflight_requires_target" | "preflight_validator" | "postcondition_predicate" | "postcondition_target_absent" | "step_up_required" | "owner_only">): boolean {
  return def.preflight_action !== undefined && def.preflight_requires_target === true && typeof def.preflight_validator === "function"
    && (typeof def.postcondition_predicate === "function" || def.postcondition_target_absent === true) && def.step_up_required === true && def.owner_only === true;
}

const REASON_MIN_CHARS = 40;

/**
 * Deterministisk vurdering av dekningstabellen mot de FAKTISKE definisjonene og adapterne. Tom liste = konsistent. Brukes av vakten (og er selv mutasjonstestet der).
 * `adapterKeys` = nøklene (`tool_id.action`) til alle registrerte adaptere (tool-gateway + domenemodulene).
 */
export function assessClassCCoverage(
  definitions: ReadonlyArray<ToolDefinition>,
  adapterKeys: ReadonlyArray<string>,
  coverage: Readonly<Record<string, ClassCCoverageEntry>> = CLASS_C_COVERAGE
): string[] {
  const violations: string[] = [];
  const classC = definitions.filter((d) => d.capability_class === "C");
  const known = new Map(classC.map((d) => [`${d.tool_id}.${d.action}`, d]));
  const adapters = new Set(adapterKeys);
  for (const [key, def] of known) {
    const entry = coverage[key];
    if (entry === undefined) {
      violations.push(`${key}: ny klasse C-handling uten dekningsstilling (legg den til i CLASS_C_COVERAGE: covered/existing_chain/owner_override/deferred)`);
      continue;
    }
    const hasAdapter = adapters.has(key);
    if (entry.status === "covered" && !hasAdapter) violations.push(`${key}: erklært covered uten registrert adapter`);
    if (entry.status !== "covered" && hasAdapter) violations.push(`${key}: har en registrert adapter men står som ${entry.status}`);
    if (entry.status === "owner_override" && !isClassCOwnerOverride(def)) violations.push(`${key}: erklært owner_override, men pipelinen behandler den ikke som eierens kontrollhandling (CLASS_C_OWNER_OVERRIDE_ACTIONS)`);
    if (entry.status !== "owner_override" && isClassCOwnerOverride(def)) violations.push(`${key}: er eierens kontrollhandling i pipelinen, men står som ${entry.status} (må være owner_override)`);
    if (entry.status === "existing_chain" && !hasOwnFullChain(def)) violations.push(`${key}: erklært existing_chain, men definisjonen har ikke lenger hele kjeden (preflight_action, krav om mål, validator, etterbetingelse, step-up, eier-kun)`);
    if (entry.status === "internal_audited" && entry.audit_proof === undefined) violations.push(`${key}: erklært internal_audited uten audit_proof (revisjon i samme transaksjon må bevises, se ClassCAuditProof)`);
    if (entry.status !== "internal_audited" && entry.audit_proof !== undefined) violations.push(`${key}: audit_proof er kun tillatt for internal_audited`);
    if (entry.status === "deferred" && entry.category === undefined) violations.push(`${key}: deferred uten kategori`);
    if (entry.status !== "deferred" && entry.category !== undefined) violations.push(`${key}: kategori er kun tillatt for deferred`);
    if (entry.reason.trim().length < REASON_MIN_CHARS) violations.push(`${key}: begrunnelsen er for kort (minst ${REASON_MIN_CHARS} tegn)`);
  }
  for (const key of Object.keys(coverage)) if (!known.has(key)) violations.push(`${key}: står i CLASS_C_COVERAGE, men finnes ikke som klasse C-handling i produksjonsregisteret (foreldet oppføring)`);
  for (const key of adapterKeys) if (!known.has(key)) violations.push(`${key}: adapter for en handling som ikke er klasse C i produksjonsregisteret`);
  return violations;
}

/** Et representativt kall for en adapter: gyldige parametre og (valgfritt) et mutasjonsresultat som etter-lesingene kan bruke (f.eks. ID-en til det opprettede). */
export interface ClassCAdapterReadSample {
  parameters: Record<string, JsonValue>;
  mutation?: ClassCMutation;
}

/**
 * A-L6 (fiks-runde 1): STATISK vakt over ALLE lesinger en adapter kan foreta. Pipelinens lesinger går direkte til transporten (forbi registeret og policyen), så hver lesing MÅ være en klasse A-handling i samme verktøy
 * eller handlingens egen `preflight_action` (`isClassCReadAllowed`, samme definisjon som gatewayens kjøretidskontroll). For hver adapter kjøres `before.reads` og `after.reads` på de oppgitte eksemplene; en adapter uten gyldig
 * eksempel, uten lesinger eller som kaster feller vakten (ellers ville en ny adapter gå ukontrollert forbi). Tom liste = ok.
 */
export function assessClassCAdapterReads(
  definitions: ReadonlyArray<ToolDefinition>,
  adapters: ReadonlyArray<ClassCAdapter>,
  samples: Readonly<Record<string, ReadonlyArray<ClassCAdapterReadSample>>>
): string[] {
  const violations = new Set<string>();
  const byKey = new Map(definitions.map((d) => [`${d.tool_id}.${d.action}`, d]));
  for (const adapter of adapters) {
    const definition = byKey.get(adapter.key);
    if (definition === undefined) {
      violations.add(`${adapter.key}: adapter uten definisjon i produksjonsregisteret`);
      continue;
    }
    const own = samples[adapter.key] ?? [];
    if (own.length === 0) {
      violations.add(`${adapter.key}: ingen eksempelparametre i vakten (en ny adapter MÅ gi minst ett gyldig eksempel, ellers er lesingene ukontrollert)`);
      continue;
    }
    own.forEach((sample, index) => {
      const invalid = adapter.validate(sample.parameters);
      if (invalid !== null) {
        violations.add(`${adapter.key}: eksempel ${index} er ugyldig (${invalid}); vakten ville ikke kontrollert noe`);
        return;
      }
      let reads: ClassCRead[];
      try {
        reads = [...adapter.before.reads(sample.parameters), ...(adapter.after.reads(sample.parameters, sample.mutation ?? { external_id: "1", data: null }, { state: {}, context: {} }) ?? [])];
      } catch (error) {
        violations.add(`${adapter.key}: eksempel ${index} fikk adapteren til å kaste ved lesing (${error instanceof Error ? error.message.slice(0, 80) : "ukjent"})`);
        return;
      }
      if (reads.length === 0) violations.add(`${adapter.key}: eksempel ${index} gir ingen lesinger (en adapter uten lesing kan ikke verifisere noe)`);
      for (const read of reads) {
        if (isClassCReadAllowed(definition, read.action, (toolId, action) => byKey.get(`${toolId}.${action}`))) continue;
        const actual = byKey.get(`${definition.tool_id}.${read.action}`);
        violations.add(`${adapter.key}: leser «${read.action}» (${actual === undefined ? "ikke registrert i verktøyet" : `klasse ${actual.capability_class}`}); en adapterlesing må være en klasse A-handling i samme verktøy eller handlingens egen preflight_action`);
      }
    });
  }
  return [...violations];
}
