/**
 * WP-MC9 del d (D4): inventaret over hvem som kan skrive i en organisasjons data UTEN å gå gjennom ToolGateway, og hvor langt livssyklusen (`suspended`, `offboarding`, ...) stenger det. DATA: universet er skrive-ruteregisteret
 * `config/security/kill-switch-routes.json` (SECFIX4-vakten krever at alle skrive-ruter står der); `wpmc9d-direct-writers.test.ts` krever nøyaktig én oppføring per rute og kontrollerer bevisene mot kildekoden.
 *
 *  port            stenges av skriveporten (`assertOrgDirectWrite`, WP-MC9 del d; `/tasks/submit` av MC2-porten)
 *  gateway         skrivingen går via `ToolGateway.execute()`, som har MC2-porten
 *  read            lesing (ev. kun revisjon/økt): uendret for suspenderte org-er
 *  identity        økt, enhet, gjenoppretting, identitetslenke: uendret (lesing og økt skal virke)
 *  owner_platform  eierens nødhandlinger og datarettigheter (sletting/eksport): MÅ virke også for suspenderte org-er
 *  dev             kun `enableDevRoutes`
 *  ungated         skriver direkte uten port (RATCHET: tallet kan bare gå ned)
 */
export type OrgWriterStatus = "port" | "gateway" | "read" | "identity" | "owner_platform" | "dev" | "ungated";

export interface OrgWriterEvidence {
  /** Tekst som må stå i rutens egen blokk i `server.ts`/`personal-routes.ts` (hvor ruten sender skrivingen videre). */
  readonly inRoute?: string;
  /** Filen der porten faktisk sitter, og teksten som beviser det. */
  readonly file: string;
  readonly needle: string;
}

export interface OrgWriterEntry {
  readonly route: string;
  readonly status: OrgWriterStatus;
  readonly evidence?: OrgWriterEvidence;
}

/** Ungated-ruter i dag. Nye skrivere må få port (eller begrunnet endring av tallet i review); tallet skal ned over tid. */
export const UNGATED_BASELINE = 45;

const SERVER = "apps/api/src/server.ts";
const post = (path: string, status: OrgWriterStatus, evidence?: OrgWriterEvidence): OrgWriterEntry => ({ route: `POST ${path}`, status, ...(evidence !== undefined ? { evidence } : {}) });
const group = (status: OrgWriterStatus, paths: readonly string[]): OrgWriterEntry[] => paths.map((p) => post(p, status));

const webhook = (path: string, inRoute: string, file: string, needle: string): OrgWriterEntry => post(path, "port", { inRoute, file, needle });
const comms = (provider: string): OrgWriterEntry =>
  post(`/webhooks/comms/${provider}`, "port", { file: "modules/comms/src/webhooks/ingest.ts", needle: "assertOrgDirectWrite(config.webhook_tenant_id, \"comms_webhook\")" });
const viaGateway = (path: string, inRoute: string, file: string = SERVER, needle = "gateway.execute("): OrgWriterEntry => post(path, "gateway", { inRoute, file, needle });

export const ORG_DIRECT_WRITERS: readonly OrgWriterEntry[] = [
  webhook("/webhooks/stripe", "ingestStripeWebhookEvent(", "modules/finance/src/service.ts", "assertOrgDirectWrite(stripeTenantId, \"stripe_webhook\")"),
  webhook("/webhooks/vipps", "ingestVippsWebhookEvent(", "modules/finance/src/service.ts", "assertOrgDirectWrite(vippsTenantId, \"vipps_webhook\")"),
  webhook("/webhooks/neonomics", "ingestNeonomicsWebhookEvent(", "modules/finance/src/service.ts", "assertOrgDirectWrite(neonomicsTenantId, \"neonomics_webhook\")"),
  webhook("/webhooks/wallester", "ingestWallesterWebhookEvent(", "modules/finance/src/card-service.ts", "assertOrgDirectWrite(tenantId, \"wallester_webhook\")"),
  webhook("/webhooks/product-usage", "productUsage.service.ingestWebhook(", "modules/business/src/product-usage-service.ts", "assertOrgDirectWrite(tenantId, \"product_usage_webhook\")"),
  comms("slack"), comms("meta"), comms("twilio"), comms("telnyx"),
  // WP-JX5a: leverandørsignert telefonihendelse; porten sitter i tjenesten etter at det ringte nummeret har avgjort tenant.
  webhook("/webhooks/telephony/events", "telephony.webhook.handle(", "modules/telephony/src/inbound.ts", "assertOrgDirectWrite(tenant, \"telephony_webhook\")"),
  viaGateway("/telephony/action", "executeTelephonyOwnerAction(", "modules/telephony/src/owner-actions.ts"),
  post("/chat", "port", { inRoute: "conversation", file: "modules/core/src/services/message-store.ts", needle: "assertOrgDirectWrite(identity.tenant_id, \"chat_message\")" }),
  post("/tasks/submit", "port", { inRoute: "orgWriteGate(", file: SERVER, needle: "orgWriteGate(authed.identity.tenant_id)" }),
  post("/incidents/repair", "port", { inRoute: "orgWriteGate(", file: SERVER, needle: "orgWriteGate(authed.identity.tenant_id)" }),

  viaGateway("/runrate/maintenance", "gateway.execute("),
  viaGateway("/owner-controls/connector-credentials", "gateway.execute("),
  viaGateway("/memory/proposals", "gateway.execute("),
  viaGateway("/executive/mutate", "gateway.execute("),
  viaGateway("/governance/mutate", "gateway.execute("),
  viaGateway("/comms/action", "executeCommsOwnerAction(", "modules/comms/src/owner-actions.ts"),
  viaGateway("/infra/execution/mutate", "executeInfraMutation(", "modules/incidents/src/infra-execution.ts"),
  viaGateway("/infra/cloud/mutate", "executeCloudMutation(", "modules/incidents/src/cloud-execution.ts"),
  viaGateway("/infra/recovery/attempt", "attemptRecovery(", "modules/incidents/src/recovery.ts"),
  viaGateway("/growth/mutate", "executeGrowthWrite(", "modules/growth/src/write/executor.ts"),
  viaGateway("/growth/experiments", "gateway.execute("),
  viaGateway("/evals/mutate", "gateway.execute("),
  post("/personal/actions/mutate", "gateway", { inRoute: "actions.run(", file: "modules/tool-gateway/src/personal/action-executor.ts", needle: "gateway.execute(" }),

  ...group("read", [
    "/chat/jobs", "/executive/query", "/evals/query", "/control/centers", "/control/center", "/runrate/query", "/value/query", "/infra/overview", "/governance/query", "/comms/preview", "/incidents/get", "/incidents/list",
    "/incidents/correlate", "/incidents/correlate/db", "/incidents/diagnosis/list", "/infra/execution/get", "/infra/cloud/read", "/growth/read", "/growth/writes/list", "/observability/docker/status",
    "/infra/status", "/owner/surfaces", "/voice/session/validate", "/tool-ledger/queue",
    "/vision/cameras/list", "/vision/status", "/vision/last-seen", "/vision/inventory", "/vision/retention/get",
    "/situations/signals/subscriptions/list", "/situations/signals/status", "/situations/signals/log", "/situations/signals/assessments", "/situations/signals/simulate", "/situations/signals/rule-tuning",
    "/personal/actions/preview", "/personal/actions/read", "/personal/actions/list", "/personal/finance/read",
    "/personal/family/topology", "/personal/family/circle", "/personal/family/invitations", "/personal/family/shares", "/personal/family/shared/read", "/personal/family/delegations",
    "/personal/family/lists", "/personal/family/list/items", "/personal/family/events",
    "/personal/dav/collections", "/personal/dav/list", "/personal/dav/get",
    "/owner/experience-ledger", "/owner/identity-profile", "/owner/knowledge-gaps"
  ]),
  // WP-JX6a: eierens profilversjon skrives direkte av lageret, gjennom den samme skriveporten som chat og minne (en suspendert org tar den ikke imot; lesing er uendret).
  post("/owner/identity-profile/write", "port", { file: "apps/api/src/identity-profile-store.ts", needle: "assertOrgDirectWrite(identity.tenant_id, \"identity_profile\")" }),
  ...group("identity", [
    "/session/authorize", "/voice/session/authorize", "/session/switch-org", "/recovery/request", "/recovery/confirm", "/recovery/cancel", "/recovery/contact/cancel",
    "/devices/challenge", "/devices/register", "/owner/identity-links"
  ]),
  ...group("owner_platform", ["/infra/pause", "/infra/resume", "/infra/degrade", "/owner/business-tenants", "/owner/memory-data"]),
  // WP-CI1a: eierens glemming av én erfaring. Kun sletting og sperremerke i eierens tenant (en datarettighet), så den MÅ virke også for suspenderte org-er. Beviset feller en utvidelse av skrivingen.
  post("/owner/experience-ledger/forget", "owner_platform", { file: "apps/api/src/experience-ledger-routes.ts", needle: "deps.forget(identity.tenant_id, experienceId, identity.person_id)" }),
  // WP-CI1b: eierens retting av det registeret sier om en erfaring (en datarettighet, som sletting): én referanse-hendelse i eierens tenant (prosjektoren avleder en delta-rad med kun referanser), ingen utføring og ingen tekst, så den MÅ virke også for suspenderte org-er.
  post("/owner/experience-ledger/correct", "owner_platform", { file: "apps/api/src/experience-ledger-routes.ts", needle: "deps.correct(identity.tenant_id, experienceId, { person_id: identity.person_id, session_id: identity.session_id })" }),
  // WP-JX7a: eieren avviser ett kunnskapshull i eierens tenant. Ruten lukker kun et eksisterende hull (ingen ny rad, ingen utføring), så den MÅ virke også for suspenderte org-er. Beviset feller en utvidelse av skrivingen.
  post("/owner/knowledge-gaps/dismiss", "owner_platform", { file: "apps/api/src/knowledge-gap-routes.ts", needle: "deps.dismiss(identity.tenant_id, gapId, { person_id: identity.person_id, session_id: identity.session_id })" }),
  // WP-MC6b: AI-grensen. Ruten kan bare stramme inn (legge til `deny` i orgens modellpolicy; `status` er lesing), så den er eierens nødhandling og MÅ virke også for suspenderte org-er. Beviset feller en utvidelse av skrivingen.
  post("/owner/ai-egress", "owner_platform", { file: "apps/api/src/ai-egress-route.ts", needle: "tenant_id: identity.tenant_id, provider_id: provider, decision: \"deny\"" }),
  // WP-MCE1: lesing med avstemming (første tildeling eller tvungen HEVING i Jarvis' egne empire-tabeller). Kan bare stramme inn (databasevakten nekter automatisk senking), så den virker også for suspenderte org-er; samme forbilde som ai-egress.
  post("/empire/tier", "owner_platform", { file: "modules/core/src/db/migrations/191_entity_security_tiers.sql", needle: "empire_tier_automatic_downgrade" }),
  // WP-MCE1: eierens klasse D-endring. Livssyklusen stenger den i lageret (kun `active`; samme regel som skriveporten), før godkjenningen forbrukes og igjen under låsen. En tvungen heving før sjekken er samme innstramming som over.
  post("/empire/tier/change", "port", { file: "modules/empire-runtime/src/store.ts", needle: "if (view.lifecycle !== \"active\") return \"not_active\";" }),
  ...group("dev", ["/worker/tick", "/tools/critical-demo"]),

  ...group("ungated", [
    // bekreftelser, finans og brief skriver egne rader direkte (virkningen går likevel via gatewayen der det finnes en)
    "/brief", "/confirmations", "/finance/actions",
    // hendelser og deployment-inntak
    "/incidents/create", "/incidents/evidence/add", "/incidents/transition", "/incidents/evidence/acquire_logs", "/incidents/diagnosis/create", "/deployments/ingest/github",
    "/tool-ledger/resolve",
    "/vision/cameras/register", "/vision/cameras/update", "/vision/cameras/remove", "/vision/retention/set", "/vision/capture/request", "/vision/capture/pending", "/vision/capture/upload",
    "/situations/signals/subscriptions/subscribe", "/situations/signals/subscriptions/set-enabled", "/situations/signals/subscriptions/remove", "/situations/signals/quiet-bypass", "/situations/signals/feedback", "/situations/signals/rule-tuning/reset",
    "/personal/actions/reconcile", "/personal/health/ingest",
    "/personal/family/bootstrap", "/personal/family/invite", "/personal/family/invitation/revoke", "/personal/family/invitation/accept", "/personal/family/invitation/decline", "/personal/family/member/remove",
    "/personal/family/leave", "/personal/family/data-tenant", "/personal/family/share/grant", "/personal/family/share/revoke", "/personal/family/delegation/grant", "/personal/family/delegation/revoke",
    "/personal/family/list/create", "/personal/family/list/item/add", "/personal/family/list/item/done", "/personal/family/event/create", "/personal/family/event/cancel",
    "/personal/dav/create", "/personal/dav/update", "/personal/dav/delete"
  ])
];

/** Skrivere uten egen HTTP-rute (kontrolleres kun for at beviset finnes; ikke del av ratchet-tallet). */
export const ORG_DIRECT_WRITERS_WITHOUT_ROUTE: readonly { readonly name: string; readonly status: OrgWriterStatus; readonly evidence: OrgWriterEvidence }[] = [
  { name: "Telegram-chat (eierens tenant)", status: "port", evidence: { file: "apps/api/src/main.ts", needle: "new TelegramCommandPoller(" } },
  { name: "levering av bakgrunnsjobber i chatten", status: "port", evidence: { file: "apps/api/src/main.ts", needle: "createDeliverySaver(new MessageStore(pool))" } },
  { name: "minneskriving fra samtale, verktøy og inntak", status: "port", evidence: { file: "modules/memory/src/memory-writer.ts", needle: "await assertOrgDirectWrite(identity.tenant_id, \"memory\")" } },
  { name: "business-sveip (utelater suspenderte org-er, MC2-katalogfilteret)", status: "gateway", evidence: { file: "apps/api/src/mc-membership.ts", needle: "setBusinessTenantCatalogFilter(" } },
  { name: "retensjon, helse og tilkoblinger (hele katalogen: må virke også for suspenderte org-er)", status: "owner_platform", evidence: { file: "modules/core/src/services/tenant-catalog.ts", needle: "export async function listAllTenantIds" } }
];
