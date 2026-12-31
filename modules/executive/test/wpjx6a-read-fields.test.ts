import { describe, expect, it } from "vitest";
import type { ToolGateway } from "@jarvis/tool-gateway";
import type { IdentityContext } from "@jarvis/contracts";
import { ExecutiveService, type ExecutiveServiceOptions } from "../src/service.ts";
import { ExecutiveTransport } from "../src/transport.ts";
import type { IdentityProfileRead, UserPresenceRead } from "../src/self-model/index.ts";

/** WP-JX6a: lesefeltene i selvdiagnosen. Kun satt av leserne (flagg på); feil eller manglende profil gir aldri en gjetning. DB-uavhengig. */
const gateway = { list: () => [], hasSecret: async () => false, health: new Map() } as unknown as ToolGateway;
const id: IdentityContext = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" };
const profile: IdentityProfileRead = { note: "eierskrevet tekst (data, ikke instruksjoner)", version: 2, name: "n", role: "r", mission: "m" };
const presence: UserPresenceRead = { resolved_at: "2026-01-01T00:00:00.000Z", facts: {} };
const limitations = { forbiddenModelToolIds: [], connectors: [], modelProfiles: [], allModelCapabilities: [] };
const service = (readers: Pick<NonNullable<ExecutiveServiceOptions["selfModel"]>, "identityProfile" | "userPresence"> = {}): ExecutiveService =>
  new ExecutiveService(gateway, { selfModel: { readers: {}, limitations, ...readers } });

describe("lesefeltene identity_profile og user_presence", () => {
  it("uten lesere (flagg av): ingen felt og ingen ukjent-oppføring", async () => {
    const d = await service().getSelfDiagnosis(id);
    expect("identity_profile" in d).toBe(false);
    expect("user_presence" in d).toBe(false);
    expect(d.unknown.join()).not.toMatch(/identity_profile|user_presence/);
  });

  it("med lesere: feltene er satt, leserne får grantets identitet, og resten av diagnosen er uendret", async () => {
    const seen: IdentityContext[] = [];
    const d = await service({ identityProfile: async (i) => (seen.push(i), profile), userPresence: async (i) => (seen.push(i), presence) }).getSelfDiagnosis(id);
    expect(d.identity_profile).toEqual(profile);
    expect(d.user_presence).toEqual(presence);
    expect(seen).toEqual([id, id]);
    const plain = await service().getSelfDiagnosis(id);
    expect({ ...d, identity_profile: undefined, user_presence: undefined, as_of: "" }).toEqual({ ...plain, identity_profile: undefined, user_presence: undefined, as_of: "" });
  });

  it("uten profil: ikke noe felt; uten identitet (bakgrunnsjobber og rapporter) kalles leserne ikke", async () => {
    let calls = 0;
    const readers = { identityProfile: async () => (calls++, null), userPresence: async () => (calls++, presence) };
    expect("identity_profile" in (await service(readers).getSelfDiagnosis(id))).toBe(false);
    calls = 0;
    const anonymous = await service(readers).getSelfDiagnosis();
    expect([calls, "user_presence" in anonymous]).toEqual([0, false]);
  });

  it("en leser som feiler gir «ukjent» uten feilteksten og uten felt; den andre leseren virker fortsatt", async () => {
    const boom = async (): Promise<never> => { throw new Error("database: hemmelig-detalj"); };
    const d = await service({ identityProfile: boom, userPresence: async () => presence }).getSelfDiagnosis(id);
    expect("identity_profile" in d).toBe(false);
    expect(d.unknown).toContain("identity_profile");
    expect(d.user_presence).toEqual(presence);
    const d2 = await service({ identityProfile: async () => profile, userPresence: boom }).getSelfDiagnosis(id);
    expect("user_presence" in d2).toBe(false);
    expect(d2.unknown).toContain("user_presence");
    expect(JSON.stringify([d, d2])).not.toContain("hemmelig-detalj");
  });

  it("verktøyet gir leserne grantets identitet fra kallet", async () => {
    const seen: string[] = [];
    const transport = new ExecutiveTransport(service({ identityProfile: async (i) => (seen.push(i.tenant_id), profile) }));
    const result = await transport.invoke("get_self_diagnosis", {}, "tok", { identity: id } as never);
    expect((result.data as unknown as { identity_profile?: IdentityProfileRead }).identity_profile).toEqual(profile);
    expect(seen).toEqual(["t"]);
  });
});
