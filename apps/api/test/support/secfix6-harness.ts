import type { AddressInfo } from "node:net";
import { createApiServer, type ApiDeps } from "../../src/server.ts";

/**
 * WP-SECFIX6: lett rute-sele UTEN database. Grant-tokenet ER emnenøkkelen (som i `wpmc1a-oidc-routes`): `verify` og `resolveIdentity` er
 * de eneste fakene (eksterne grenser: grant-lageret og identitetsoppslaget). Alt i `createApiServer` og rutene under test er den ekte koden.
 * `ownerGate` er predikatet kontrollsentrene bruker (`ownerPredicate`), bygget av test-eierens person og tenant.
 */
export const SF6_OWNER_PERSON = "person-sf6-owner";
export const SF6_OWNER_TENANT = "tenant-sf6-owner";

export interface FakeSubject {
  person_id: string;
  tenant_id: string;
  auth_strength: "passive" | "active" | "signed";
  channel: string;
  /** Kun for tester som trenger en delegert identitet gjennom hele ruten. */
  delegation_id?: string;
}

/** Standardsubjektene: eier (tre styrker), medlem i samme tenant (signert), eier-lignende identitet i en annen tenant. */
export const SF6_SUBJECTS: Record<string, FakeSubject> = {
  "owner-signed": { person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, auth_strength: "signed", channel: "web" },
  "owner-active": { person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, auth_strength: "active", channel: "web" },
  "owner-passive": { person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, auth_strength: "passive", channel: "web" },
  "owner-voice": { person_id: SF6_OWNER_PERSON, tenant_id: SF6_OWNER_TENANT, auth_strength: "signed", channel: "voice" },
  "member-signed": { person_id: "person-sf6-member", tenant_id: SF6_OWNER_TENANT, auth_strength: "signed", channel: "web" },
  "member-active": { person_id: "person-sf6-member", tenant_id: SF6_OWNER_TENANT, auth_strength: "active", channel: "web" },
  "elsewhere-signed": { person_id: SF6_OWNER_PERSON, tenant_id: "tenant-sf6-elsewhere", auth_strength: "signed", channel: "web" }
};

export function fakeAuthDeps(subjects: Record<string, FakeSubject> = SF6_SUBJECTS): Record<string, unknown> {
  return {
    grants: {
      verify: async (token: string) => {
        const s = subjects[token];
        if (s === undefined) return { ok: false, reason: "grant_invalid" };
        return { ok: true, grant: { person_id: s.person_id, tenant_id: s.tenant_id, memory_space: "personal", session_id: `s-${token}`, device_id: `d-${token}`, channel: s.channel, auth_strength: s.auth_strength } };
      }
    },
    identity: {
      resolveIdentity: async (i: Record<string, string>) => {
        const s = subjects[(i["session_id"] ?? "").slice(2)];
        // Samme form som `IdentityService.buildContext`: `memory_space` blir `memory_space_id` (ingen ekstra nøkler, så en ekte gateway/policy godtar identiteten).
        const { memory_space, ...rest } = i;
        return { ok: true, identity: { ...rest, memory_space_id: memory_space, ...(s?.delegation_id !== undefined ? { delegation_id: s.delegation_id } : {}) } };
      }
    },
    owner: { tenant_id: SF6_OWNER_TENANT, person_id: SF6_OWNER_PERSON },
    ownerGate: (identity: { person_id: string; tenant_id: string; delegation_id?: string }) =>
      identity.person_id === SF6_OWNER_PERSON && identity.tenant_id === SF6_OWNER_TENANT && identity.delegation_id === undefined,
    policy: { authorize: async () => ({ decision: "ALLOW", reason: "test_allow" }) },
    emergencyBrake: { killSwitch: { isActiveDurable: async () => false } },
    rateLimits: { perIpPerMinute: 100_000, authPerIpPerMinute: 100_000, perDevicePerMinute: 100_000 }
  };
}

export interface Rig {
  base: string;
  post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

export async function startRig(extra: Record<string, unknown>, subjects?: Record<string, FakeSubject>): Promise<Rig> {
  const server = createApiServer({ ...fakeAuthDeps(subjects), ...extra } as unknown as ApiDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    async post(path, body) {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try { parsed = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { parsed = { __raw: text }; }
      return { status: res.status, body: parsed };
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}
