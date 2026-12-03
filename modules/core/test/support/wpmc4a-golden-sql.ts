/**
 * WP-MC4a K8: den LÅSTE setningsrekken (mellomrom normalisert) som utstedelsen (`authorizeProvenDevice`) og `verify` kjører med flagget `JARVIS_MC_DEVICE_TRUST` AV, med og uten org-sesjoner (MC-3). Rekken er tatt opp fra koden FØR noen
 * trust-gren ble koblet inn og er identisk med MC3-spissen (grunnlaget): `git diff` mot den viser ingen endrede SQL-linjer i disse banene. Brukes kun av `wpmc4a-off-differential.test.ts`.
 */
const AUDIT_INSERT = "INSERT INTO audit_events (tenant_id, person_id, session_id, device_id, type, decision, reason, tool_id, action, capability_class, payload, task_id, trace_id, actor_kind, process) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)";

const AUTHORIZE_HEAD = [
  "BEGIN",
  "SELECT set_config('jarvis.tenant_id', $1, true)",
  "SELECT pt.status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired, o.lifecycle_state FROM person_tenants pt LEFT JOIN organizations o ON o.tenant_id = pt.tenant_id WHERE pt.person_id = $1 AND pt.tenant_id = $2",
  "SELECT 1 FROM devices WHERE device_id = $1 AND tenant_id = $2 AND person_id = $3 AND revoked_at IS NULL",
  "SELECT memory_space_id FROM memory_spaces WHERE tenant_id = $1 AND space = $2",
  "SELECT public_key_pem, device_kind, device_kind_source FROM devices WHERE device_id = $1 AND tenant_id = $2 AND person_id = $3 AND revoked_at IS NULL FOR UPDATE",
  "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
  "SELECT session_id FROM sessions WHERE tenant_id = $1 AND person_id = $2 AND status = 'active' ORDER BY last_active_at DESC LIMIT 1 FOR UPDATE",
  "UPDATE sessions SET last_channel = $2, last_device_id = $3, last_active_at = now() WHERE session_id = $1",
  AUDIT_INSERT
];

const GRANT_INSERT_MAIN = "INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, issued_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0), to_timestamp($11 / 1000.0))";
const GRANT_INSERT_ORG = "INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, issued_at, expires_at, membership_epoch, policy_version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0), to_timestamp($11 / 1000.0), $12, $13)";
const MEMBERSHIP_FACTS = "SELECT pt.status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired, pt.membership_epoch, o.lifecycle_state FROM person_tenants pt LEFT JOIN organizations o ON o.tenant_id = pt.tenant_id WHERE pt.person_id = $1 AND pt.tenant_id = $2";

const VERIFY_MAIN_SELECT = "SELECT g.person_id, g.device_id, g.session_id, g.memory_space, g.channel, g.auth_strength, g.device_key_fingerprint, g.revoked_at, (EXTRACT(EPOCH FROM g.expires_at) * 1000)::bigint AS expires_at_ms, d.public_key_pem, d.device_kind FROM session_grants g LEFT JOIN devices d ON d.device_id = g.device_id AND d.tenant_id = g.tenant_id WHERE g.grant_id = $1";
const VERIFY_ORG_SELECT = "SELECT g.person_id, g.device_id, g.session_id, g.memory_space, g.channel, g.auth_strength, g.device_key_fingerprint, g.revoked_at, (EXTRACT(EPOCH FROM g.expires_at) * 1000)::bigint AS expires_at_ms, d.public_key_pem, d.device_kind, g.membership_epoch AS bound_epoch, g.policy_version AS bound_policy_version, (pt.person_id IS NOT NULL) AS member_exists, pt.status AS member_status, (pt.valid_from IS NULL OR pt.valid_from <= now()) AS member_started, (pt.valid_to IS NULL OR pt.valid_to > now()) AS member_not_expired, pt.membership_epoch AS current_epoch, o.lifecycle_state AS org_state FROM session_grants g LEFT JOIN devices d ON d.device_id = g.device_id AND d.tenant_id = g.tenant_id LEFT JOIN person_tenants pt ON pt.person_id = g.person_id AND pt.tenant_id = g.tenant_id LEFT JOIN organizations o ON o.tenant_id = g.tenant_id WHERE g.grant_id = $1";

export const GOLDEN = {
  /** `authorizeProvenDevice`, org-sesjoner PÅ (MC-3): medlemskapsfakta lest rett før grant-INSERT-en, tre revisjonsrader til slutt. */
  authorizeOrg: [...AUTHORIZE_HEAD, MEMBERSHIP_FACTS, GRANT_INSERT_ORG, AUDIT_INSERT, AUDIT_INSERT, AUDIT_INSERT, "COMMIT"] as string[],
  /** `authorizeProvenDevice`, org-sesjoner AV (main): to revisjonsrader etter grant-INSERT-en. */
  authorizeMain: [...AUTHORIZE_HEAD, GRANT_INSERT_MAIN, AUDIT_INSERT, AUDIT_INSERT, "COMMIT"] as string[],
  /** `verify`, org-sesjoner PÅ. */
  verifyOrg: ["SELECT jarvis_session_grant_tenant($1) AS tenant_id", "BEGIN", "SELECT set_config('jarvis.tenant_id', $1, true)", VERIFY_ORG_SELECT, "COMMIT"] as string[],
  /** `verify`, org-sesjoner AV (main). */
  verifyMain: ["SELECT jarvis_session_grant_tenant($1) AS tenant_id", "BEGIN", "SELECT set_config('jarvis.tenant_id', $1, true)", VERIFY_MAIN_SELECT, "COMMIT"] as string[]
};
