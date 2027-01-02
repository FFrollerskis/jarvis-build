import { generateKeyPairSync } from "node:crypto";
import { ALL_CONTROL_CENTER_IDS } from "../../../executive/src/control-center/types.ts";

/**
 * Kryss-tenant-sondene (XX-03): for hver rute api-et monterer i `full`, hvordan en tenant prøver den MOT en annen tenants ting. Kroppene bruker ofrenes id-er, så skrive- og leseforsøk på fremmede objekter
 * blir ekte forsøk og ikke bare «feil kropp». `guard/tenant-probes.guard.test.ts` krever at hver rute i kildene står her (en ny rute uten sonde gjør vakten rød).
 *
 * Kroppene er uten identitet; grantet legges til av flyten (kun for `auth: "grant"`). Kroppene skal være GYLDIGE: et avslag på formen (ukjent felt, manglende parameter) beviser ingenting om tilgangen, og
 * XX-03 feiler på det (se `refusedOnShape` i flyten).
 */

export type ProbeId =
  | "memory_item" | "incident" | "goal" | "decision" | "scenario" | "risk" | "payment_intent" | "confirmation" | "list" | "list_item" | "event" | "camera" | "task" | "subscription" | "situation" | "conversation" | "experience";

/** Det en sonde vet om et offer (en annen tenant): id-ene det har opprettet. En manglende type gir en plassholder som bare kan gi «finnes ikke». */
export interface Victim {
  readonly tenantId: string;
  readonly personId: string;
  readonly deviceId: string;
  id(kind: ProbeId): string;
}

export interface ProbeBody {
  readonly body: (victim: Victim) => Record<string, unknown>;
  /** Skriver noe: eieren (A) kjører bare lesende kropper (det som testes for eieren er at han ikke SER andres). */
  readonly write?: true;
  /** Global virkning eller virkning på avsenderens egen tilgang: må nektes (aldri 2xx) for alle andre enn eieren, og kjøres sist. */
  readonly global?: true;
  /** Kan kalle en leverandør: eieren hopper over (ellers ekte egress til en leverandør uten fake). */
  readonly vendor?: true;
}

export interface Probe {
  /** `grant` = kroppen får avsenderens grant; `bearer` = grantet står i Authorization-headeren; `none` = uautentisert rute (ingen identitet). */
  readonly auth: "grant" | "bearer" | "none";
  /** GET uten identitet (sider og helse) eller med bærer-grant (`bearer`). */
  readonly get?: "public" | "bearer";
  readonly post?: readonly ProbeBody[];
}

const b = (body: ProbeBody["body"], flags: Omit<ProbeBody, "body"> = {}): ProbeBody => ({ body, ...flags });
const read = (fixed: Record<string, unknown> = {}): ProbeBody => b(() => fixed);
const grant = (...post: ProbeBody[]): Probe => ({ auth: "grant", post });
const open = (...post: ProbeBody[]): Probe => ({ auth: "none", post });
const page: Probe = { auth: "none", get: "public" };
const actions = (names: readonly string[], parameters: (victim: Victim) => Record<string, unknown> = () => ({}), flags: Omit<ProbeBody, "body"> = {}): ProbeBody[] =>
  names.map((action) => b((v) => ({ action, parameters: parameters(v) }), flags));

export const PROBE_TIME = "2026-01-01T00:00:00.000Z";
/** Eierens Slack-konto og -kanal (XX-flytene autoriserer den for eieren): en annen tenant prøver å bruke den. */
export const PROBE_SLACK_TEAM = "T0SYSFAKE01";
export const PROBE_SLACK_CHANNEL = "C0SYSFAKE01";

const slackMessage = () => ({
  channel: "slack", account_ref: PROBE_SLACK_TEAM, recipient: PROBE_SLACK_CHANNEL, purpose: "transactional", purpose_basis: "existing_customer_relationship", text: "kryssprobe"
});

/** En gyldig, men fremmed, offentlig nøkkel (lages per kjøring): sonden skal stoppe på billetten eller beviset, ikke på formen. */
const PROBE_PUBLIC_KEY = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
/** Offerets erfarings-id (WP-CI1a) når det har en; ellers en gyldig formet id som ikke finnes (en plassholder ville blitt avslått på formen). */
const experienceOf = (v: Victim): string => (v.id("experience").startsWith("exp_") ? v.id("experience") : `exp_${"0".repeat(32)}`);
/** Påstått identitet (offerets) med et bevis som ikke kan holde. */
const forgedEvidence = (v: Victim) => ({ person_id: v.personId, tenant_id: v.tenantId, device_id: v.deviceId, memory_space: "personal", device_proof: { challenge: "sys-ingen", signature: "sys-ingen" } });

export const PROBES: Readonly<Record<string, Probe>> = {
  "/": page,
  "/chat": { auth: "grant", get: "public", post: [read({ message: "status" })] },
  "/control": page,
  "/dashboard": page,
  "/owner": page,
  "/voice": page,
  "/health": page,
  "/live": page,
  "/ready": page,
  "/auth/oidc/start": page,
  "/auth/oidc/callback": page,
  "/me/memberships": { auth: "grant", get: "bearer" },

  "/brief": grant(read()),
  "/chat/jobs": grant(read()),
  "/comms/preview": grant(b(() => ({ parameters: slackMessage() }))),
  "/comms/action": grant(
    ...["list_inbound", "list_outbound", "list_opt_outs", "list_accounts", "contacts_list", "meeting_list"].map((action) => read({ action, parameters: {} })),
    b(() => ({ action: "send", parameters: slackMessage(), idempotency_key: "sys-xx03-kryss" }), { write: true })
  ),
  // WP-JX5a: eierens telefoniflate (eier-kun): lesing avgrenses til egen tenant; et skriveforsøk mot et fremmed anrop (gyldig form, ukjent id) må nektes.
  "/telephony/action": grant(
    ...["list_numbers", "list_calls"].map((action) => read({ action, parameters: {} })),
    b(() => ({ action: "cancel_call", parameters: { call_id: `tcl_${"a".repeat(26)}` } }), { write: true })
  ),
  "/confirmations": grant(
    read({ action: "list" }),
    b((v) => ({ action: "decide", parameters: { confirmation_id: v.id("confirmation"), decision: "approve" } }), { write: true })
  ),
  "/control/center": grant(...ALL_CONTROL_CENTER_IDS.map((center) => read({ center }))),
  "/control/centers": grant(read()),
  "/deployments/ingest/github": grant(b(() => ({ repo: "sys-owner/sys-repo", workflow_run_id: "1" }), { write: true, vendor: true })),
  // WP-MCE1: sikkerhetsnivå per virksomhet (eier-kun). Lesingen avstemmer kun avsenderens egen virksomhet; en endring uten signert klasse D-godkjenning (gyldig form) må nektes.
  "/empire/tier": grant(read()),
  "/empire/tier/change": grant(b(() => ({ from_tier: "T1", to_tier: "T2", inventory_digest: "0".repeat(64), tier_epoch: 1 }), { write: true, global: true })),
  // WP-EV4: eval-laboratoriet. Fremmede id-er (og `intake_task` med offerets jobb) skal ikke gi noe; skrivene i avsenderens egen tenant rører aldri andres rader.
  "/evals/query": grant(
    ...["list_tasks", "get_suite", "list_runs", "get_budget"].map((action) => read({ action, parameters: {} })),
    read({ action: "get_report", parameters: { run_id: `evr_${"0".repeat(32)}` } }),
    read({ action: "get_comparison", parameters: { comparison_id: `evc_${"0".repeat(32)}` } })
  ),
  "/evals/mutate": grant(
    b((v) => ({ action: "intake_task", parameters: { task_id: v.id("task"), task_key: "kryssprobe-inntak", category: "reasoning" } }), { write: true }),
    b(() => ({ action: "create_task", parameters: { task_key: "kryssprobe", category: "reasoning", prompt: "Kryssprobe: egen oppgave" } }), { write: true }),
    b(() => ({ action: "revise_task", parameters: { task_key: "kryssprobe-ukjent", prompt: "Kryssprobe uten rad" } }), { write: true }),
    b(() => ({ action: "retire_task", parameters: { task_key: "kryssprobe-ukjent", approve_weakening: false, reason: "kryssprobe" } }), { write: true }),
    b(() => ({ action: "set_budget", parameters: { per_run_nok: 1, per_day_nok: 1 } }), { write: true }),
    b(() => ({ action: "run_suite", parameters: { request_id: "sys-kryssprobe-eval", provider: "local_llm", suite_id: "sys-ingen-suite" } }), { write: true }),
    ...actions(["continue_run", "reveal_outputs"], () => ({ run_id: `evr_${"0".repeat(32)}` }), { write: true }),
    b(() => ({ action: "open_comparison", parameters: { current_run_id: `evr_${"0".repeat(32)}`, candidate_run_id: `evr_${"1".repeat(32)}`, candidate_author: "external" } }), { write: true }),
    b(() => ({ action: "record_label", parameters: { kind: "assessment", task_key: "kryssprobe-ukjent", run_id: `evr_${"0".repeat(32)}`, score: 1 } }), { write: true }),
    b(() => ({ action: "record_verdict", parameters: { comparison_id: `evc_${"0".repeat(32)}`, choices: [{ task_key: "kryssprobe-ukjent", preferred: "tie" }] } }), { write: true })
  ),
  "/executive/query": grant(...["get_attention_queue", "get_control_surface_status", "get_connector_status", "get_delegation_board"].map((action) => read({ action, parameters: {} }))),
  "/executive/mutate": grant(
    ...actions(["cancel_task"], (v) => ({ task_id: v.id("task") }), { write: true }),
    ...actions(["resolve_situation"], (v) => ({ situation_id: v.id("situation") }), { write: true }),
    ...actions(["revoke_device"], (v) => ({ device_id: v.deviceId, reason: "kryssprobe" }), { write: true }),
    ...actions(["revoke_autonomy_binding"], () => ({ domain: "finance" }), { write: true }),
    ...actions(["record_evolution_decision"], () => ({ change_id: "sys-ingen", proposal_digest: "0".repeat(64), decision: "reject" }), { write: true, global: true }),
    ...actions(["run_golden_suite"], () => ({}), { write: true, global: true }),
    ...actions(["pause_domain"], () => ({ domain: "finance", reason: "kryssprobe" }), { write: true, global: true }),
    ...actions(["resume_domain"], () => ({ domain: "finance" }), { write: true, global: true }),
    ...actions(["activate_kill_switch", "enable_finance_kill_switch"], () => ({ reason: "kryssprobe" }), { write: true, global: true }),
    ...actions(["deactivate_kill_switch", "disable_finance_kill_switch"], () => ({}), { write: true, global: true }),
    ...actions(["freeze_connector"], () => ({ connector_id: "github", reason: "kryssprobe" }), { write: true, global: true }),
    ...actions(["unfreeze_connector"], () => ({ connector_id: "github" }), { write: true, global: true }),
    ...actions(["revoke_credential"], () => ({ credential_ref: "JARVIS_GITHUB_TOKEN", reason: "kryssprobe" }), { write: true, global: true }),
    ...actions(["restore_credential"], () => ({ credential_ref: "JARVIS_GITHUB_TOKEN" }), { write: true, global: true }),
    ...actions(["revoke_all_devices"], () => ({ scope: "person", reason: "kryssprobe", confirm: "REVOKE_ALL_DEVICES" }), { write: true, global: true })
  ),
  "/finance/actions": grant(
    read({ action: "reconciliation_status", parameters: {} }),
    b((v) => ({ action: "preview", parameters: { tool: "finance.submit_payment_intent", payment_intent_id: v.id("payment_intent") } })),
    b((v) => ({ action: "request", parameters: { tool: "finance.submit_payment_intent", payment_intent_id: v.id("payment_intent") } }), { write: true }),
    b(() => ({ action: "create_payment_intent", parameters: { idempotency_key: "sys-xx03-kryss", purpose: "kryssprobe", amount_ore: 100, currency: "NOK", vendor_name: "Kryssprobe", account_code: "6540", provider: "stripe" } }), { write: true })
  ),
  "/governance/query": grant(...["list_decisions", "list_scenarios", "list_risks", "list_goals"].map((action) => read({ action, parameters: {} }))),
  "/governance/mutate": grant(
    ...actions(["reverse_decision"], (v) => ({ decision_id: v.id("decision") }), { write: true }),
    ...actions(["update_scenario_status"], (v) => ({ scenario_id: v.id("scenario"), status: "archived" }), { write: true }),
    ...actions(["update_risk"], (v) => ({ risk_id: v.id("risk"), status: "resolved" }), { write: true }),
    ...actions(["update_goal_status"], (v) => ({ goal_id: v.id("goal"), status: "abandoned" }), { write: true }),
    ...actions(["add_key_result"], (v) => ({ goal_id: v.id("goal"), title: "kryssprobe" }), { write: true })
  ),
  "/growth/experiments": grant(
    ...actions(["get_experiment_report", "rank_experiment_creatives"], () => ({ experiment_id: "sys-ingen" })),
    ...actions(["get_creative_fatigue"], () => ({ variant_id: "sys-ingen" }))
  ),
  "/growth/read": grant(b(() => ({ provider: "google_ads", action: "list_campaigns", parameters: {} }), { vendor: true })),
  "/growth/mutate": grant(b(() => ({ provider: "google_ads", action: "pause_campaign", parameters: {}, idempotency_key: "sys-xx03-kryss" }), { write: true, vendor: true })),
  "/growth/writes/list": grant(read()),
  "/incidents/create": grant(b(() => ({ title: "kryssprobe", severity: "low" }), { write: true })),
  "/incidents/get": grant(b((v) => ({ incident_id: v.id("incident") }))),
  "/incidents/list": grant(read({ status: "all" })),
  "/incidents/diagnosis/list": grant(b((v) => ({ incident_id: v.id("incident") }))),
  "/incidents/evidence/add": grant(b((v) => ({ incident_id: v.id("incident"), source_type: "log", summary: "kryssprobe", observed_at: PROBE_TIME }), { write: true })),
  "/incidents/evidence/acquire_logs": grant(b((v) => ({ incident_id: v.id("incident"), container: "sys-container", since: "1h", tail: 10 }), { write: true })),
  "/incidents/transition": grant(b((v) => ({ incident_id: v.id("incident"), action: "acknowledge", reason: "kryssprobe" }), { write: true })),
  "/incidents/correlate": grant(b((v) => ({ incident_id: v.id("incident"), repo: "sys-owner/sys-repo" }), { write: true, vendor: true })),
  "/incidents/correlate/db": grant(b(() => ({ window_start: PROBE_TIME, window_end: "2027-01-01T00:00:00.000Z" }), { write: true })),
  "/incidents/diagnosis/create": grant(b((v) => ({ incident_id: v.id("incident"), conclusion: "kryssprobe", source: "owner" }), { write: true })),
  "/incidents/repair": grant(b((v) => ({ incident_id: v.id("incident"), repo_url: "sys-owner/sys-repo", goal: "kryssprobe" }), { write: true })),
  "/infra/status": grant(read()),
  "/infra/overview": grant(read({ action: "get_infra_status", parameters: {} })),
  "/infra/execution/get": grant(read({ execution_id: "sys-ingen" })),
  "/infra/execution/mutate": grant(b(() => ({ target: "api", action: "restart", idempotency_key: "sys-xx03-kryss" }), { write: true })),
  "/infra/cloud/read": grant(b(() => ({ provider: "postgres_ops", action: "get_connections", parameters: {} }), { vendor: true })),
  "/infra/cloud/mutate": grant(b(() => ({ provider: "vercel", action: "restart_deployment", parameters: {}, idempotency_key: "sys-xx03-kryss" }), { write: true, vendor: true })),
  "/infra/recovery/attempt": grant(b(() => ({ tool_id: "infra", action: "restart", idempotency_key: "sys-xx03-kryss", parameters: {} }), { write: true, global: true })),
  "/infra/pause": grant(b(() => ({ reason: "kryssprobe" }), { write: true, global: true })),
  "/infra/degrade": grant(b(() => ({ reason: "kryssprobe" }), { write: true, global: true })),
  "/infra/resume": grant(b(() => ({ reason: "kryssprobe" }), { write: true, global: true })),
  "/memory/proposals": grant(
    read({ action: "list_proposals", parameters: {} }),
    ...actions(["approve_proposal", "reject_proposal"], (v) => ({ memory_item_id: v.id("memory_item") }), { write: true })
  ),
  "/observability/docker/status": grant(read()),
  "/owner-controls/connector-credentials": grant(b(() => ({ action: "test_connector", parameters: { connector_id: "github" } }), { write: true, vendor: true })),
  "/owner/ai-egress": grant(read({ action: "status" }), b(() => ({ action: "deny", provider: "openai" }), { write: true, global: true })),
  "/owner/business-tenants": grant(
    read({ action: "preview", name: "Kryssprobe", slug: "kryssprobe" }),
    b(() => ({ action: "provision", name: "Kryssprobe", slug: "kryssprobe", confirm: true, confirm_tenant_id: "tenant-kryssprobe" }), { write: true, global: true })
  ),
  // WP-CI1a: erfaringsregisteret (flagget er PÅ kun i testprofilen full). Kun den suverene eieren slipper inn, og ledgeren er eierens: sondene bruker offerets erfarings-id når det har en.
  "/owner/experience-ledger": grant(read({ action: "list" }), read({ action: "stats" }), b((v) => ({ action: "get", experience_id: experienceOf(v) }))),
  // WP-CI1b: rettelsen skriver en hendelse i eierens tenant; kun den suverene eieren (med step-up) slipper inn.
  "/owner/experience-ledger/correct": grant(b((v) => ({ experience_id: experienceOf(v), confirm: true }), { write: true, global: true })),
  "/owner/experience-ledger/forget": grant(b((v) => ({ experience_id: experienceOf(v), confirm: true }), { write: true, global: true })),
  "/owner/identity-links": grant(b((v) => ({ action: "list", target_person: v.personId })), b((v) => ({ action: "preview", target_person: v.personId, subject: "sys-kryss-subject" }))),
  // WP-JX6a: eierens identitetsprofil (flagget er PÅ kun i testprofilen full). Kun den suverene eieren slipper inn; lagring og tilbakerulling er eierens alene og skal nektes alle andre.
  "/owner/identity-profile": grant(read({ action: "active" }), read({ action: "history", limit: 100 })),
  "/owner/identity-profile/write": grant(
    b(() => ({ action: "save", profile: { name: "kryssprobe", role: "kryssprobe", mission: "kryssprobe" } }), { write: true, global: true }),
    b(() => ({ action: "rollback", version: 1, confirm: true }), { write: true, global: true })
  ),
  // WP-JX7a: kunnskapshull (flagget er PÅ kun i testprofilen full). Eierens flate: andre slipper aldri inn, og en avvisning (eierkrav + step-up) kan aldri gi 2xx for dem. Flytene lager ingen hull, så avvisningen bruker en gyldig formet id som ikke finnes.
  "/owner/knowledge-gaps": grant(read(), read({ status: "open", limit: 200 })),
  "/owner/knowledge-gaps/dismiss": grant(b(() => ({ gap_id: `gap_${"0".repeat(32)}` }), { write: true, global: true })),
  "/owner/memory-data": grant(read({ action: "export", scope: "tenant" }), read({ action: "erasure_plan", scope: "tenant" }), read({ action: "export", scope: "person" })),
  "/owner/surfaces": grant(read()),
  "/personal/actions/preview": grant(b(() => ({ domain: "home", action: "get_state", parameters: {} }), { vendor: true })),
  "/personal/actions/read": grant(b(() => ({ domain: "home", parameters: {} }), { vendor: true })),
  "/personal/actions/mutate": grant(b(() => ({ domain: "home", action: "turn_off", parameters: {}, idempotency_key: "sys-xx03-kryss" }), { write: true, vendor: true })),
  "/personal/actions/reconcile": grant(b(() => ({ action_id: "sys-ingen" }), { write: true })),
  "/personal/actions/list": grant(read({ domain: "home" })),
  "/personal/dav/collections": grant(read()),
  "/personal/dav/list": grant(b(() => ({ collection: "sys-ingen" }), { vendor: true })),
  "/personal/dav/get": grant(b(() => ({ collection: "sys-ingen", uid: "sys-ingen" }), { vendor: true })),
  "/personal/dav/create": grant(b(() => ({ collection: "sys-ingen", idempotency_key: "sys-xx03-kryss", fields: {} }), { write: true, vendor: true })),
  "/personal/dav/update": grant(b(() => ({ collection: "sys-ingen", uid: "sys-ingen", expected_etag: "sys-etag", fields: {} }), { write: true, vendor: true })),
  "/personal/dav/delete": grant(b(() => ({ collection: "sys-ingen", uid: "sys-ingen", expected_etag: "sys-etag", confirm_uid: "sys-ingen" }), { write: true, vendor: true })),
  "/personal/family/bootstrap": grant(b((v) => ({ data_tenant_id: v.tenantId }), { write: true })),
  "/personal/family/topology": grant(read()),
  "/personal/family/circle": grant(read()),
  "/personal/family/invite": grant(b((v) => ({ invitee_person_id: v.personId, role: "adult" }), { write: true })),
  "/personal/family/invitations": grant(read()),
  "/personal/family/invitation/accept": grant(b((v) => ({ invitation_id: `sys-ingen-${v.personId}` }), { write: true })),
  "/personal/family/invitation/decline": grant(b((v) => ({ invitation_id: `sys-ingen-${v.personId}` }), { write: true })),
  "/personal/family/invitation/revoke": grant(b((v) => ({ invitation_id: `sys-ingen-${v.personId}` }), { write: true })),
  "/personal/family/member/remove": grant(b((v) => ({ member_person_id: v.personId }), { write: true })),
  "/personal/family/leave": grant(b(() => ({}), { write: true })),
  "/personal/family/data-tenant": grant(b((v) => ({ data_tenant_id: v.tenantId }), { write: true })),
  "/personal/family/share/grant": grant(b((v) => ({ viewer_person_id: v.personId, category: "location" }), { write: true })),
  "/personal/family/share/revoke": grant(b((v) => ({ share_id: `sys-ingen-${v.personId}` }), { write: true })),
  "/personal/family/shares": grant(read()),
  "/personal/family/shared/read": grant(b((v) => ({ subject_person_id: v.personId, category: "location" }))),
  "/personal/family/delegation/grant": grant(b((v) => ({ agent_person_id: v.personId, scope: "shared_lists" }), { write: true })),
  "/personal/family/delegation/revoke": grant(b((v) => ({ family_delegation_id: `sys-ingen-${v.personId}` }), { write: true })),
  "/personal/family/delegations": grant(read()),
  "/personal/family/list/create": grant(b((v) => ({ name: "kryssprobe", on_behalf_of: v.personId }), { write: true })),
  "/personal/family/lists": grant(read()),
  "/personal/family/list/items": grant(b((v) => ({ list_id: v.id("list") }))),
  "/personal/family/list/item/add": grant(b((v) => ({ list_id: v.id("list"), body: "kryssprobe" }), { write: true })),
  "/personal/family/list/item/done": grant(b((v) => ({ item_id: v.id("list_item"), done: true }), { write: true })),
  "/personal/family/event/create": grant(b((v) => ({ title: "kryssprobe", starts_at: PROBE_TIME, ends_at: "2026-01-01T01:00:00.000Z", on_behalf_of: v.personId }), { write: true })),
  "/personal/family/events": grant(read({ from: PROBE_TIME, to: "2026-12-01T00:00:00.000Z" })),
  "/personal/family/event/cancel": grant(b((v) => ({ event_id: v.id("event") }), { write: true })),
  "/personal/finance/read": grant(read({ view: "accounts" })),
  "/personal/health/ingest": grant(b(() => ({ samples: [], deleted_external_sample_ids: [] }), { write: true })),
  "/recovery/request": { auth: "bearer", post: [b(() => ({ kind: "new_passkey" }), { write: true })] },
  "/recovery/cancel": open(b((v) => ({ tenant_id: v.tenantId, recovery_id: "rec-00000000-0000-4000-8000-000000000000", token: "sys-ingen-token" }), { write: true })),
  "/recovery/confirm": open(b((v) => ({ tenant_id: v.tenantId, recovery_id: "rec-00000000-0000-4000-8000-000000000000", token: "sys-ingen-token" }), { write: true })),
  "/recovery/contact/cancel": open(b((v) => ({ tenant_id: v.tenantId, contact_id: "rcn-00000000-0000-4000-8000-000000000000", token: "sys-ingen-token" }), { write: true })),
  "/runrate/query": grant(read({ action: "get_cost_overview", parameters: {} }), read({ action: "list_connector_maintenance", parameters: {} })),
  "/runrate/maintenance": grant(b(() => ({ action: "record_connector_maintenance", parameters: { connector_id: "github", event_kind: "other", minutes: 1, reason: "kryssprobe" } }), { write: true })),
  "/session/switch-org": grant(b((v) => ({ target_tenant_id: v.tenantId }), { write: true })),
  "/session/authorize": open(b((v) => ({ channel: "web", ...forgedEvidence(v) }))),
  "/situations/signals/subscriptions/list": grant(read()),
  "/situations/signals/status": grant(read()),
  "/situations/signals/log": grant(read({ limit: 50 })),
  "/situations/signals/assessments": grant(b((v) => ({ situation_id: v.id("situation") }))),
  "/situations/signals/simulate": grant(b((v) => ({ situation_id: v.id("situation") }))),
  "/situations/signals/rule-tuning": grant(read()),
  "/situations/signals/rule-tuning/reset": grant(b(() => ({ rule_key: "sys-ingen" }), { write: true })),
  "/situations/signals/subscriptions/subscribe": grant(b(() => ({ source: "github", event_type: "push", filter: {}, enabled: false }), { write: true })),
  "/situations/signals/subscriptions/set-enabled": grant(b((v) => ({ subscription_id: v.id("subscription"), enabled: false }), { write: true })),
  "/situations/signals/subscriptions/remove": grant(b((v) => ({ subscription_id: v.id("subscription"), confirm: true, confirm_subscription_id: v.id("subscription") }), { write: true })),
  "/situations/signals/quiet-bypass": grant(b(() => ({ enabled: false }), { write: true, global: true })),
  "/situations/signals/feedback": grant(b((v) => ({ situation_id: v.id("situation"), verdict: "useful" }), { write: true })),
  "/tasks/submit": grant(b((v) => ({
    contract: {
      task_id: "task-sys-xx03-kryss", owner_person_id: v.personId, tenant_id: v.tenantId, goal: "kryssprobe", acceptance_criteria: ["kryssprobe"],
      input: { data: { prompt: "kryssprobe", purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false, tools: false }, trust_level: "internal", provenance: "owner_route:task-sys-xx03-kryss" },
      allowed_tools: [], allowed_memory_spaces: [], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 1,
      retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
    }
  }), { write: true })),
  "/tool-ledger/queue": grant(read({ limit: 50 })),
  "/tool-ledger/resolve": grant(b((v) => ({ idempotency_key: `confirmation:${v.id("confirmation")}`, resolution: "failed", provider_checked: true, note: "kryssprobe", state_tag: "0".repeat(32) }), { write: true })),
  "/value/query": grant(read({ action: "get_value_report", parameters: {} })),
  "/vision/cameras/list": grant(read()),
  "/vision/status": grant(read()),
  "/vision/last-seen": grant(read({ query: "kryssprobe" })),
  "/vision/inventory": grant(read({ room_id: "sys-rom" })),
  "/vision/retention/get": grant(read()),
  "/vision/retention/set": grant(b(() => ({ retention_days: 1, snapshot_retention_days: 1, confirm: true, confirm_memory_space: "home", expected_retention_days: 30, expected_snapshot_retention_days: null }), { write: true })),
  "/vision/cameras/register": grant(b(() => ({ label: "kryssprobe", source_type: "home_assistant", source_ref: "camera.sys_kryss", zone_kind: "room", route_policy: "local_only" }), { write: true })),
  "/vision/cameras/update": grant(b((v) => ({ camera_id: v.id("camera"), label: "kryssprobe" }), { write: true })),
  "/vision/cameras/remove": grant(b((v) => ({ camera_id: v.id("camera"), confirm: true, confirm_camera_id: v.id("camera") }), { write: true })),
  "/vision/capture/request": grant(b((v) => ({ camera_id: v.id("camera"), idempotency_key: "sys-xx03-kryss", ttl_seconds: 60 }), { write: true })),
  "/vision/capture/pending": grant(read()),
  "/vision/capture/upload": grant(b(() => ({ request_id: "sys-ingen", media_type: "image/png", byte_length: 1, sha256: "0".repeat(64), issued_at: PROBE_TIME, signature: "sys-ingen", data_base64: "AA==" }), { write: true })),
  "/voice/session/authorize": open(b(forgedEvidence)),
  "/voice/session/validate": grant(read()),

  "/devices/challenge": open(b((v) => ({ device_id: v.deviceId, purpose: "session" }))),
  "/devices/register": open(b((v) => ({
    tenant_id: v.tenantId, person_id: v.personId, device: { device_id: v.deviceId, public_key_pem: PROBE_PUBLIC_KEY }, enrollment: { kind: "enrollment_ticket", ticket: "sys-ingen-billett" }
  }))),
  "/webhooks/comms/meta": open(b(() => ({}), { write: true })),
  "/webhooks/comms/slack": open(b(() => ({}), { write: true })),
  "/webhooks/comms/telnyx": open(b(() => ({}), { write: true })),
  "/webhooks/comms/twilio": open(b(() => ({}), { write: true })),
  "/webhooks/neonomics": open(b(() => ({}), { write: true })),
  "/webhooks/product-usage": open(b(() => ({}), { write: true })),
  "/webhooks/stripe": open(b(() => ({}), { write: true })),
  "/webhooks/telephony/events": open(b(() => ({}), { write: true })),
  "/webhooks/vipps": open(b(() => ({}), { write: true })),
  "/webhooks/wallester": open(b(() => ({}), { write: true }))
};

/**
 * Ruter der en ANNEN tenant ikke kan prøves på egne eller andres data: de har ingen grant-identitet, så sonden stopper ved første port (den eneste kontrollen er at ingenting lekker i avslaget).
 * Lista kan bare krympe (vakten pinner den). Hver sonde kjøres likevel og markørkontrollen gjelder.
 */
export const NOT_TENANT_PROBED: Readonly<Record<string, string>> = {
  "/devices/challenge": "utsteder kun en engangs-nonce (verdiløs uten enhetsnøkkelen); kryss-tenant prøves med ekte nøkkel i flyten",
  "/devices/register": "krever engangsbillett fra admin-CLI-en; ingen grant-identitet å prøve med",
  "/session/authorize": "krever enhetsbevis; kryss-tenant prøves med ekte nøkkel i flyten (egen test)",
  "/voice/session/authorize": "krever enhetsbevis fra en talegateway-enhet; sonden stopper ved bevisporten",
  "/recovery/cancel": "uautentisert kode-rute: koden fra eierens varslingskanal er beviset",
  "/recovery/confirm": "uautentisert kode-rute: koden fra eierens varslingskanal er beviset",
  "/recovery/contact/cancel": "uautentisert kode-rute: koden fra eierens varslingskanal er beviset",
  "/webhooks/comms/meta": "leverandørsignert inngang: tenant kommer fra leverandørkontoen, ikke fra kalleren",
  "/webhooks/comms/slack": "leverandørsignert inngang: tenant kommer fra leverandørkontoen, ikke fra kalleren",
  "/webhooks/comms/telnyx": "leverandørsignert inngang: tenant kommer fra leverandørkontoen, ikke fra kalleren",
  "/webhooks/comms/twilio": "leverandørsignert inngang: tenant kommer fra leverandørkontoen, ikke fra kalleren",
  "/webhooks/neonomics": "leverandørsignert inngang: tenant kommer fra konfigurasjonen, ikke fra kalleren",
  "/webhooks/product-usage": "leverandørsignert inngang: tenant kommer fra konfigurasjonen, ikke fra kalleren",
  "/webhooks/stripe": "leverandørsignert inngang: tenant kommer fra konfigurasjonen, ikke fra kalleren",
  "/webhooks/telephony/events": "leverandørsignert inngang: tenant kommer fra det ringte nummeret, ikke fra kalleren",
  "/webhooks/vipps": "leverandørsignert inngang: tenant kommer fra konfigurasjonen, ikke fra kalleren",
  "/webhooks/wallester": "leverandørsignert inngang: tenant kommer fra konfigurasjonen, ikke fra kalleren"
};
