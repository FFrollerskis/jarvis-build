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

  describe("verktøyet: profil og tilstedeværelse går aldri til sky, ukjent modell eller tredjepartskanal", () => {
    const local = { provider: "ollama", model: "lokal" };
    const run = async (over: { channel?: string; servingModel?: { provider: string; model: string }; servedLocally?: false }) => {
      let reads = 0;
      const executive = new ExecutiveService(gateway, {
        ...(over.servedLocally === false ? {} : { servedLocally: (m: { provider: string }) => m.provider === "ollama" }),
        selfModel: { readers: {}, limitations, identityProfile: async () => (reads++, profile), userPresence: async () => (reads++, presence) }
      });
      const result = await new ExecutiveTransport(executive).invoke("get_self_diagnosis", {}, "tok", { identity: { ...id, channel: over.channel ?? "web" }, ...(over.servingModel ? { servingModel: over.servingModel } : {}) } as never);
      return { data: result.data as Record<string, unknown>, reads };
    };
    const withheld = (r: { data: Record<string, unknown>; reads: number }): void => {
      expect(r.reads).toBe(0);
      expect(["identity_profile" in r.data, "user_presence" in r.data, "personal_context" in r.data]).toEqual([false, false, false]);
      expect(r.data["summary_no"]).toBeDefined();
    };
    const given = (r: { data: Record<string, unknown>; reads: number }): void => {
      expect(r.reads).toBe(2);
      expect(r.data["identity_profile"]).toEqual(profile);
      expect(r.data["user_presence"]).toEqual(presence);
      // Merket står FØRST, så også en avkortet utdata bærer det.
      expect(Object.keys(r.data)[0]).toBe("personal_context");
      expect(r.data["personal_context"]).toBe(true);
    };

    it("sky- og ukjent modell: feltene leses ikke engang", async () => {
      withheld(await run({ servingModel: { provider: "openai", model: "gpt-5" } }));
      withheld(await run({ servingModel: { provider: "ukjent-leverandør", model: "x" } }));
      // Et oppsett uten lokalitetsregel kan ikke vise at modellen er lokal.
      withheld(await run({ servingModel: local, servedLocally: false }));
    });

    it("lokal modell og eierens rute uten modell får dem", async () => {
      given(await run({ servingModel: local }));
      given(await run({}));
    });

    it("kanalen avgjør også: tredjepartskanaler og tale får dem aldri, heller ikke lokalt", async () => {
      for (const channel of ["telegram", "voice", "slack", "discord", "twilio", "watch", "system"]) {
        withheld(await run({ channel }));
        withheld(await run({ channel, servingModel: local }));
      }
      for (const channel of ["web", "desktop", "api", "mobile"]) given(await run({ channel }));
    });
  });

  it("verktøyet gir leserne grantets identitet fra kallet", async () => {
    const seen: string[] = [];
    const transport = new ExecutiveTransport(service({ identityProfile: async (i) => (seen.push(i.tenant_id), profile) }));
    const result = await transport.invoke("get_self_diagnosis", {}, "tok", { identity: id } as never);
    expect((result.data as unknown as { identity_profile?: IdentityProfileRead }).identity_profile).toEqual(profile);
    expect(seen).toEqual(["t"]);
  });
});
