import { SweepFanoutSpecSchema, type SweepFanoutSpec } from "@jarvis/contracts";

/**
 * WP-MC9 del a (A3): SVEIPREGISTERET SOM DATA. Én rad per fan-out-funksjon (`run*ForAllTenants`; 24 funksjoner i 23 filer: 23 funnet på `main` 33a407cd i 22 filer, pluss EV11-sveipet som kom inn etter B1). Raden sier hva sveipet GJØR (katalog, identitet, credentials, modell, mottaker), og avgjørelsen
 * (`decision.ts`) bruker KUN disse feltene: en ny sveipfunksjon får ingen fan-out-regel før den står her (en vakt i `apps/api/test/wpmc9-guards.test.ts` feller et sveip uten rad og en rad uten sveip). Registeret er kilden systemregisteret (SYS-INT/CRIT1) senere skal lese; formatet er derfor enkelt og stabilt.
 *
 * Hver rad er klassifisert ved å LESE sveipkoden og tjenesten den kaller (ikke gjettet fra navnet); i tvil gjelder den STRENGESTE verdien (`owner_global`, `uses_model: true`, `audience: owner`). Hva klassifiseringen betyr for en EKSTERN org (D-41/D-64: egne org-er beholder dagens fan-out):
 *  - ingen sveip er `per_org` i dag (alle leverandør-credentials er ETT globalt eier-tilkoblet par), så en ekstern org får INGEN connector-sveip etter MC9 (RT4 lukkes som «ingen ekstern org sveipes med eierens credentials», ikke som «ekstern org får egne sveip»);
 *  - en ekstern org får heller ingen sveip som kjører med eierens identitet, sender til eieren eller sender innhold til en MODELL (LLM) før MC6b er landet;
 *  - `uses_model` betyr MODELLEGRESS (innhold sendes til en modell), ikke «bruker en vektortjeneste». En LOKAL-KUN embedding er ikke modellegress: `memory-reembed-sweep` kaller `assertLocalEmbedding` som første setning, og `vision-maintenance-sweep` fyller vektorer kun
 *    gjennom en lokal-kun leverandør (den lette kjøringen rører ingen embedding). Begge er derfor `uses_model: false` (fiksrunde 1, F3: en bevisst omklassifisering etter lesing av koden, ikke en svekket vakt). Kun `memory-retention-sweep` (LLM-kall for dagssammendrag)
 *    og `situation-sweep` (valgfri modellassistanse) er `uses_model: true`. Forbehold: lokalitet er leverandørens deklarerte egenskap pluss eierens oppsett; endepunktets privathet kontrolleres ved oppstart kun med `JARVIS_LOCAL_MODEL_URL_GUARD=on` (standard av);
 *  - en ekstern org får de rene org-interne vedlikeholdssveipene (ingen modellegress, ingen credentials): tretten av de 24 (EV11-utfallslagersveipet er det trettende).
 * RETENSJON: `retention: true` betyr at en ekskludering lar dataene stå uten konsolidering/sletting etter policy for den orgen (memory-retention gjør oppsummering FØR invalidering og kan ikke deles uten å endre semantikken: meldt, ikke ombygget). Det er det ENESTE retensjonssveipet en ekstern org mister
 * ved `enforce` (pluss A6: en ekstern tenant i `owner_tenants` mister ALLE sveip).
 *
 * Alle jobbnavn er det første strengargumentet i `new DailyScheduler(` i `apps/api/src/main.ts`. `vision-maintenance-sweep` er den ENE indirekte koblingen (blokken kaller `visionRuntime.fullMaintenance()`, som kaller funksjonen; den kalles også fra en `setInterval`
 * hvert 15. minutt): derfor `scheduler_link: "indirect"`. Re-embed-sparket 30 s etter oppstart og lettvedlikeholdet dekkes uten en linje i `main.ts`, fordi sveipet navngir seg selv i sin egen fil.
 */
const ROWS = [
  // ------------------------------------------------------------------------------------------------------------------------------------------------ business-katalogen (14; EV11-tillegget, også business-katalog, står sist)
  {
    job_name: "finance-spend-integrity-sweep", fn: "runFinanceSpendIntegritySweepForAllTenants", catalog: "business", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Rent databasesveip (`SpendService(pool)`): synk av orgens egne utgifts- og kostnadsrader, avstemming og avviksflagg. Ingen leverandørkall, ingen modell, ingen melding."
  },
  {
    job_name: "stripe-payment-sync", fn: "runStripePaymentSyncForAllTenants", catalog: "business", identity: "none", credentials: "owner_global", connector_ids: ["stripe"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Utfallssynk mot Stripe med ETT globalt eier-tilkoblet credential (tenant-oppløseren er en miljøvariabel, ikke tenant-parametrisert)."
  },
  {
    job_name: "vipps-payment-sync", fn: "runVippsPaymentSyncForAllTenants", catalog: "business", identity: "none", credentials: "owner_global", connector_ids: ["vipps"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Utfallssynk mot Vipps med ETT globalt eier-tilkoblet credential-sett (ikke tenant-parametrisert)."
  },
  {
    job_name: "neonomics-sweep", fn: "runNeonomicsSweepForAllTenants", catalog: "business", identity: "none", credentials: "owner_global", connector_ids: ["neonomics"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Open-banking-synk (samtykke, kontoer, transaksjoner, betalingsstatus) med ETT globalt credential-par; avstemming og avvik er lokale steg, men sveipet som helhet bruker det delte credentialet."
  },
  {
    job_name: "wallester-sweep", fn: "runWallesterSweepForAllTenants", catalog: "business", identity: "none", credentials: "owner_global", connector_ids: ["wallester"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Kortsynk (korttilstand, autorisasjoner, transaksjoner) med ETT globalt credential-sett; avstemming og avvik er lokale steg, men sveipet som helhet bruker det delte credentialet."
  },
  {
    job_name: "finance-reconcile-sweep", fn: "runFinanceReconciliationForAllTenants", catalog: "business", identity: "owner", credentials: "owner_global", connector_ids: ["fiken"], uses_model: false, audience: "owner", retention: false, scheduler_link: "direct",
    reason: "Regnskapslesing (Fiken) med globalt credential, og varsel til eierens Telegram via eierens identitet (`notified` i rapporten). Lokale avstemmingssteg alene ville vært org-interne, men varslet og leseren gjør hele sveipet eier-bundet."
  },
  {
    job_name: "business-open-loop-sweep", fn: "runOpenLoopSweepForAllTenants", catalog: "business", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: true, scheduler_link: "direct",
    reason: "Databasesveip (`OpenLoopService(pool)`): deteksjon av åpne løkker, pluss retensjon av rå produktbruk-hendelser (400 dager) som eget steg. Deteksjon er ikke levering: ingen melding, ingen leverandør, ingen modell."
  },
  {
    job_name: "business-weekly-brief", fn: "runBusinessWeeklyBriefForAllTenants", catalog: "business", identity: "owner", credentials: "owner_global", connector_ids: ["telegram"], uses_model: false, audience: "owner", retention: false, scheduler_link: "direct",
    reason: "Ukebrief: leser orgens data DIREKTE fra databasen (`generateWeeklyBrief(pool, tenantId)`, ikke via ToolGateway) og leverer til eierens Telegram med eierens identitet og tenant satt til orgen. Ekskludering må skje FØR kroppen (RT5)."
  },
  {
    job_name: "situation-sweep", fn: "runSituationSweepForAllTenants", catalog: "business", identity: "owner", credentials: "owner_global", connector_ids: ["telegram"], uses_model: true, audience: "owner", retention: false, scheduler_link: "direct",
    reason: "Situasjonssveip: ingest fra åpne løkker og hendelser, evidens-først leveranse til eierens Telegram med eierens identitet, og auto-ACT kun under eier-policy. Valgfri modellassistanse (`JARVIS_SITUATION_MODEL_ASSIST`) gir `uses_model: true` (strengeste verdi)."
  },
  {
    job_name: "business-events-sync", fn: "runBusinessEventSyncForAllTenants", catalog: "business", identity: "system", credentials: "owner_global", connector_ids: ["gmail", "google_calendar"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Gmail/Kalender-synk via ToolGateway med `person_id: system` mot eierens ene tilkoblede Google-konto (delt for alle tenants). Q-48: eier-tilkoblede credentials avslås for `system` med `credential_not_bound_to_identity`."
  },
  {
    job_name: "conversation-graph-sync", fn: "runConversationGraphSyncForAllTenants", catalog: "business", identity: "system", credentials: "owner_global", connector_ids: ["gmail"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Gmail-identitetskobling via ToolGateway med `person_id: system` mot eierens tilkoblede Google-konto (Q-48, som business-events-sync)."
  },
  {
    job_name: "business-scoring-recalc", fn: "runScoringSweepForAllTenants", catalog: "business", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Deterministisk rekalkulering av lead-/opportunity-score (`ScoringService(pool)`, regelbasert v1, ingen modell). Kun orgens egne rader."
  },
  {
    job_name: "support-inbox-sync", fn: "runSupportInboxSyncForAllTenants", catalog: "business", identity: "system", credentials: "owner_global", connector_ids: ["gmail"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Gmail-innboksavstemming via ToolGateway med `person_id: system` mot eierens tilkoblede Google-konto (Q-48, som business-events-sync)."
  },
  {
    job_name: "growth-action-recommendation-sweep", fn: "runActionRecommendationSweepForAllTenants", catalog: "business", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Rent databasesveip: avviksdeteksjon over orgens egne kampanjeutgifter og anbefalingsrader (beslutningslag, aldri utførelse; ingen AI-inferens). Resultatet er orgens egne rader."
  },
  // ------------------------------------------------------------------------------------------------------------------------------------------------ alle-katalogen (9; personlige tenants er med)
  {
    job_name: "location-retention-sweep", fn: "runLocationRetentionSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: true, scheduler_link: "direct",
    reason: "Oppbevaring av lokasjonsobservasjoner per (tenant, space): rene databasesletter (`LocationService(pool)`). Kjører for en ekstern org også."
  },
  {
    job_name: "health-retention-sweep", fn: "runHealthRetentionSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: true, scheduler_link: "direct",
    reason: "Oppbevaring av helseobservasjoner: rene databasesletter (`HealthService(pool)`). Kjører for en ekstern org også."
  },
  {
    job_name: "vision-retention-sweep", fn: "runVisionRetentionSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: true, scheduler_link: "direct",
    reason: "Oppbevaring av kamerahendelser per (tenant, space): rene databasesletter (`VisionService(pool)`). Kjører for en ekstern org også."
  },
  {
    job_name: "vision-maintenance-sweep", fn: "runVisionMaintenanceSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: true, scheduler_link: "indirect",
    indirect_via: "apps/api/src/vision-runtime.ts (fullMaintenance og lightMaintenance, den siste også fra en setInterval hvert 15. minutt)",
    reason: "Vedlikehold av bilder, inventar, opptaksforespørsler og gravsteiner. Den FULLE kjøringen fyller manglende vektorer via embedding-leverandøren, som er lokal-kun (`assertLocalEmbedding` i `modules/memory/src/embedding.ts` kaster for en sky-leverandør; `apps/api/src/vision-runtime.ts` slår ellers av vektorene med `vision_embeddings_disabled`); den LETTE kjøringen rører ingen embedding. Lokal-kun embedding er ikke modellegress: `uses_model: false` (fiksrunde 1, F3; endepunktet er eierens oppsett)."
  },
  {
    job_name: "memory-retention-sweep", fn: "runMemoryRetentionSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: true, audience: "org_internal", retention: true, scheduler_link: "direct",
    reason: "Konsolidering av gamle episodiske minner til dagssammendrag: LLM-kall (`summaries.generateDaily`) FØR originalene invalideres. Kan ikke deles uten å endre semantikken; en ekstern org får derfor ikke konsolideringen før modellegress er avklart (MC6b) eller en modellfri konsolideringsvariant finnes. Det ENESTE org-interne sveipet som er modellegress."
  },
  {
    job_name: "memory-reembed-sweep", fn: "runMemoryReembedSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Re-embedding av minner som mangler vektor for gjeldende modell. `assertLocalEmbedding` (`modules/memory/src/embedding.ts`) er FØRSTE setning i sveipet og kaster `memory_embedding_must_be_local` for en sky-leverandør før noen tenant leses: lokal-kun. Lokal-kun embedding er ikke modellegress: `uses_model: false` (fiksrunde 1, F3; endepunktet er eierens oppsett, kontrollert ved oppstart kun når URL-vakten for lokale modeller er slått på: `apps/api/src/local-model-endpoints.ts`). Kalles også 30 s etter oppstart (`maxRows: 500`)."
  },
  {
    job_name: "memory-resensitize-sweep", fn: "runMemoryResensitizeSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Regelbasert omregning av minnesensitivitet (kun heving, med revisjon); ingen modell, ingen credentials."
  },
  {
    job_name: "memory-profile-sweep", fn: "runMemoryProfileSweepForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "Deterministisk rekompilering av minneprofilen per space (ingen LLM); kun orgens egne rader."
  },
  {
    job_name: "tool-ledger-reconcile", fn: "runLedgerReconcileForAllTenants", catalog: "all", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
    reason: "TTL-overganger i verktøy-ledgeren (`reserved` til `unknown_outcome`, `unverified` til `needs_resolution`): kun statusflytting og revisjon i orgens egen tenant, aldri en retry eller et leverandørkall. Listen er injiserbar (`listTenants`)."
  },
  // ------------------------------------------------------------------------------------------------------------------------------------------------ tillegg etter funnet (EV11, flettet inn etter B1)
  {
    job_name: "evolution-outcome-ledger-sweep", fn: "runOutcomeLedgerSweepForAllTenants", catalog: "business", identity: "none", credentials: "none", connector_ids: [], uses_model: false, audience: "org_internal", retention: true, scheduler_link: "direct",
    reason: "Fører avgjorte vekst-eksperimenter inn i utfallslageret (EV-11) og sletter beslutningstrær eldre enn oppbevaringsgrensen: rent databasesveip (`projectTenant` leser vekstregisteret og skriver via lagerets skriveport; `runOutcomeRetention` er DELETE i SQL). Ingen verktøykall, leverandør, credential, modell eller melding; `person_id: system` er kun aktør på radene i orgens egen tenant. Jobben planlegges kun med `JARVIS_EV_OUTCOME_LEDGER=on`. `retention: true`: en ekskludering lar utløpte beslutningstrær stå. Kjører også for en ekstern org."
  }
] as const;

type RowShape = Omit<SweepFanoutSpec, "connector_ids" | "indirect_via"> & { readonly connector_ids: readonly string[]; readonly indirect_via?: string };
const _rowsMatchSchemaShape: readonly RowShape[] = ROWS;
void _rowsMatchSchemaShape;

export type SweepName = (typeof ROWS)[number]["job_name"];

function deepFreeze(spec: SweepFanoutSpec): Readonly<SweepFanoutSpec> {
  return Object.freeze({ ...spec, connector_ids: Object.freeze([...spec.connector_ids]) as unknown as string[] });
}

function buildRegistry(): ReadonlyMap<SweepName, Readonly<SweepFanoutSpec>> {
  const out = new Map<SweepName, Readonly<SweepFanoutSpec>>();
  const fns = new Set<string>();
  for (const row of ROWS) {
    // Radene valideres ved innlasting (en feil rad feller importen i testene, aldri en stille avvikende avgjørelse i drift).
    const spec = SweepFanoutSpecSchema.parse(row);
    if (out.has(spec.job_name as SweepName)) throw new Error(`sweep_registry_duplicate_job_name:${spec.job_name}`);
    if (fns.has(spec.fn)) throw new Error(`sweep_registry_duplicate_fn:${spec.fn}`);
    fns.add(spec.fn);
    out.set(spec.job_name as SweepName, deepFreeze(spec));
  }
  return out;
}

/** Registeret, frosset: nøkkel = jobbnavn. En vilkårlig streng som ikke er et jobbnavn finnes ikke her (`sweepSpec` gir `undefined`). */
export const SWEEP_REGISTRY: ReadonlyMap<SweepName, Readonly<SweepFanoutSpec>> = buildRegistry();

export const SWEEP_NAMES: readonly SweepName[] = Object.freeze([...SWEEP_REGISTRY.keys()]);

export function isSweepName(value: unknown): value is SweepName {
  return typeof value === "string" && SWEEP_REGISTRY.has(value as SweepName);
}

export function sweepSpec(name: string): Readonly<SweepFanoutSpec> | undefined {
  return SWEEP_REGISTRY.get(name as SweepName);
}

/**
 * De `new DailyScheduler(`-blokkene i `main.ts` som IKKE kaller en `run*ForAllTenants` (5 av 29): hver har en begrunnelse for hvorfor den ikke er per-org fan-out. Vakten i `apps/api/test/wpmc9-guards.test.ts` krever at hver blokk i `main.ts` er enten en registerrad eller
 * står her (en NY planlagt jobb må velge), og at ingen står begge steder. `job_name` er det første strengargumentet (`daily-brief` er standardnavnet når argumentet mangler).
 */
export const NON_FANOUT_SCHEDULER_JOBS: ReadonlyArray<{ readonly job_name: string; readonly reason: string }> = Object.freeze([
  { job_name: "daily-brief", reason: "Eierens personlige morgenbrief: ETT kall mot eierens egen tenant (`ownerIdentity`), ingen tenant-oppramsing." },
  { job_name: "evolution-radar-sweep", reason: "Radar over kilder eieren selv har valgt; kun eierens tenant (`radarSweepFailures(summary, owner.tenant_id)`), ingen tenant-oppramsing." },
  {
    job_name: "operational-retention-sweep",
    reason: "Plattformens driftsoppbevaring i SQL (`prune_operational_data()`, SECURITY DEFINER med faste gulv i RLS-policyene): sletter utløpte driftsrader på tvers av tenants uten å lese orgens innhold inn i prosessen; ingen modell, ingen credentials. En ekstern orgs driftsrader slettes altså etter samme gulv."
  },
  { job_name: "policy-decision-retention-sweep", reason: "Oppbevaring av policy-journalen i SQL (`prune_policy_decisions()`, fast gulv på 30 dager): samme klasse som operational-retention-sweep; ingen tenant-oppramsing i TypeScript." },
  {
    job_name: "connector-health-sweep",
    reason: "Daglig credential-helsetest via ToolGateway med eierens identitet i eierens egen tenant (`runConnectorHealthSweep(toolGateway, ownerIdentity)`), og rotasjonsmåling KUN for eierens tenant (`vaultV2.rotationSweep(owner.tenant_id)`); ingen tenant-oppramsing."
  }
]);
