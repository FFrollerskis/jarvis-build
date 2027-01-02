import { OWNER_STEP_UP_CHANNELS, type AuthStrength, type Channel, type IdentityContext } from "@jarvis/contracts";
import { fingerprintPem, readMembershipFactsOn, withTenantTransaction } from "@jarvis/core";
import { deny, type EmpireCaller, type EmpireServiceDeps } from "./grant-context.ts";

/**
 * WP-MCE2: den som KALLER. Alt leses på nytt fra sesjonsgrantet og enhetsraden i hjemtenanten: klientens identitet brukes kun til å SAMMENLIGNE, aldri som kilde for kanal, styrke eller enhet.
 * Rekkefølgen er fastlagt (nødbrems, hjemtenant, sesjon, eier, step-up, enhet, medlemskap) og ethvert avvik er et avslag.
 */
export interface Presenter {
  readonly person_id: string;
  /** `session_grants.grant_id`: det er DENNE EmpireGrant-et bindes til (ikke samtalesesjonen). */
  readonly session_grant_id: string;
  readonly conversation_id: string;
  readonly device_id: string;
  readonly device_key_fingerprint: string;
  readonly channel: Channel;
  readonly auth_strength: AuthStrength;
  readonly session_expires_at_ms: number;
  /** Enhetens offentlige nøkkel (PEM) slik den står NÅ: besittelsesbeviset verifiseres mot denne. */
  readonly public_key_pem: string;
}

export interface PresenterRequirements {
  readonly killSwitch: boolean;
  readonly stepUp: boolean;
  readonly trustedDevice: boolean;
}

interface SessionRow {
  person_id: string;
  device_id: string;
  session_id: string;
  channel: Channel;
  auth_strength: AuthStrength;
  device_key_fingerprint: string;
  revoked_at: Date | null;
  expires_at_ms: string;
}

interface DeviceRow {
  person_id: string;
  public_key_pem: string | null;
  trust_state: string;
  revoked_at: Date | null;
}

async function killSwitchActive(deps: EmpireServiceDeps): Promise<boolean> {
  try {
    return (await deps.authority.killSwitchActive()) !== false;
  } catch {
    return true;
  }
}

function isOwner(deps: EmpireServiceDeps, identity: IdentityContext): boolean {
  try {
    return deps.authority.isOwner(identity) === true;
  } catch {
    return false;
  }
}

function stepUpSatisfied(deps: EmpireServiceDeps, auth_strength: AuthStrength, channel: Channel): boolean {
  // Vår egen regel FØRST (signert sesjonsgrant på en eierkanal), porten kan kun legge til krav.
  if (auth_strength !== "signed" || !OWNER_STEP_UP_CHANNELS.has(channel)) return false;
  try {
    return deps.authority.stepUpDenial({ auth_strength, channel }) === undefined;
  } catch {
    return false;
  }
}

export async function requirePresenter(deps: EmpireServiceDeps, caller: EmpireCaller, requirements: PresenterRequirements, nowMs: number): Promise<Presenter> {
  if (requirements.killSwitch && (await killSwitchActive(deps))) deny("kill_switch_active");
  const identity = caller.identity;
  if (identity.tenant_id !== deps.home_tenant_id) deny("not_home_tenant");

  const { session, device, membership } = await withTenantTransaction(deps.pool, deps.home_tenant_id, async (client) => {
    const sessions = await client.query<SessionRow>(
      `SELECT person_id, device_id, session_id, channel, auth_strength, device_key_fingerprint, revoked_at, floor(EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at_ms
         FROM session_grants WHERE tenant_id = $1 AND grant_id = $2`,
      [deps.home_tenant_id, caller.session_grant_id]
    );
    const row = sessions.rows[0];
    if (row === undefined) return { session: undefined, device: undefined, membership: undefined };
    const devices = await client.query<DeviceRow>("SELECT person_id, public_key_pem, trust_state, revoked_at FROM devices WHERE tenant_id = $1 AND device_id = $2", [deps.home_tenant_id, row.device_id]);
    return { session: row, device: devices.rows[0], membership: await readMembershipFactsOn(client, row.person_id, deps.home_tenant_id) };
  });

  if (session === undefined) deny("session_invalid");
  if (session.person_id !== identity.person_id || session.device_id !== identity.device_id || session.session_id !== identity.session_id) deny("session_mismatch");
  if (session.revoked_at !== null) deny("session_revoked");
  const expiresAt = Number(session.expires_at_ms);
  if (!(expiresAt > nowMs)) deny("session_expired");

  const effective: IdentityContext = { ...identity, tenant_id: deps.home_tenant_id, channel: session.channel, auth_strength: session.auth_strength };
  if (!isOwner(deps, effective)) deny("not_owner");
  if (requirements.stepUp && !stepUpSatisfied(deps, session.auth_strength, session.channel)) deny("step_up_required");

  if (device === undefined || device.person_id !== session.person_id || device.revoked_at !== null || device.public_key_pem === null) deny("device_revoked");
  if (requirements.trustedDevice && device.trust_state !== "trusted") deny("device_not_trusted");
  if (fingerprintPem(device.public_key_pem) !== session.device_key_fingerprint) deny("device_key_rotated");

  if (membership === undefined || !membership.exists || membership.status !== "active" || !membership.started || !membership.not_expired) deny("home_membership_inactive");

  return Object.freeze({
    person_id: session.person_id,
    session_grant_id: caller.session_grant_id,
    conversation_id: session.session_id,
    device_id: session.device_id,
    device_key_fingerprint: session.device_key_fingerprint,
    channel: session.channel,
    auth_strength: session.auth_strength,
    session_expires_at_ms: expiresAt,
    public_key_pem: device.public_key_pem
  });
}
