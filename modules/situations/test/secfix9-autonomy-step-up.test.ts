import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { SituationsTransport, situationsToolDefinitions } from "../src/transport.ts";
import { OTHER, OWNER, TENANT_A, identity, startG4Db, type G4Db } from "./support/wpg4-db.ts";

/**
 * WP-SECFIX9 T4: å opprette eller endre en autonomi-binding (`situations.set_autonomy_policy`) krever eier OG step-up (enhetssignert økt fra en eier-kanal), håndhevet i gatewayen (ikke bare i motoren).
 * Tilbakekall (`clear_autonomy_policy`) og pauser er BREMSER og skal aldri kreve step-up.
 */
const SPACE = "business" as const;
const signed = (over: Partial<IdentityContext> = {}): IdentityContext => ({ ...identity(TENANT_A, SPACE), auth_strength: "signed", ...over });
const active = (over: Partial<IdentityContext> = {}): IdentityContext => ({ ...identity(TENANT_A, SPACE), auth_strength: "active", ...over });
const BIND = { domain: "pipeline", tool_id: "telegram", action: "notify", parameters: { message: "x" } } as const;

describe("A: definisjonene (rene)", () => {
  const transport = new SituationsTransport({} as never, {} as never);
  const flagVariants = [{}, { autonomyExpiry: true, autonomyScope: true }] as const;

  it("set_autonomy_policy er eier-kun og krever step-up, med og uten signal-flaggene", () => {
    for (const options of flagVariants) {
      const def = situationsToolDefinitions(transport, options).find((d) => d.action === "set_autonomy_policy")!;
      expect(def.step_up_required, JSON.stringify(options)).toBe(true);
      expect(def.owner_only, JSON.stringify(options)).toBe(true);
    }
  });

  it("bremsene (tilbakekall, pauser) og lesingene krever ALDRI step-up", () => {
    for (const d of situationsToolDefinitions(transport, { autonomyExpiry: true, autonomyScope: true })) {
      if (d.action === "set_autonomy_policy") continue;
      expect(d.step_up_required === true, `${d.tool_id}.${d.action}`).toBe(false);
    }
  });
});

describe("C: gatewayen håndhever eier + step-up (ekte Postgres, ekte gateway)", () => {
  let db: G4Db;
  beforeAll(async () => { db = await startG4Db("sf9_stepup"); }, 240_000);
  afterAll(async () => { await db?.stop(); }, 120_000);
  beforeEach(async () => { await db.reset(); });

  const policies = () => db.engine.listAutonomyPolicies(TENANT_A, SPACE);
  const set = (gateway: ReturnType<G4Db["newGateway"]>["gateway"], who: IdentityContext, key: string, extra: Record<string, JsonValue> = {}) =>
    gateway.execute({ identity: who, tool_id: "situations", action: "set_autonomy_policy", parameters: { ...BIND, ...extra } as unknown as Record<string, JsonValue>, idempotency_key: key });

  it("en eier-økt uten enhetssignatur (`active`) nektes, og ingen binding opprettes", async () => {
    const { gateway } = db.newGateway();
    const res = await set(gateway, active(), "sf9-su-1");
    expect(res.ok).toBe(false);
    expect((res as { reason?: string }).reason).toContain("step_up_required:signed_device_session");
    expect(await policies()).toEqual([]);
  });

  it("en signert økt fra en kanal som ikke er en eier-kanal nektes (Telegram)", async () => {
    const { gateway } = db.newGateway();
    const res = await set(gateway, signed({ channel: "telegram" }), "sf9-su-2");
    expect(res.ok).toBe(false);
    expect((res as { reason?: string }).reason).toContain("step_up_required:channel_telegram_not_allowed");
    expect(await policies()).toEqual([]);
  });

  it("en annen person enn eieren nektes selv med signert økt (motorens eier-vakt, ingen binding)", async () => {
    const { gateway } = db.newGateway();
    const res = await set(gateway, signed({ person_id: OTHER }), "sf9-su-3");
    expect(res.ok).toBe(false);
    expect(await policies()).toEqual([]);
  });

  it("eieren med signert økt fra en eier-kanal lykkes, og aktøren på raden er eieren", async () => {
    const { gateway } = db.newGateway();
    const res = await set(gateway, signed(), "sf9-su-4");
    expect(res.ok).toBe(true);
    const rows = await policies();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ domain: "pipeline", tool_id: "telegram", action: "notify", actor_person_id: OWNER });
  });

  it("tilbakekall er en bremse: `clear_autonomy_policy` virker for eieren UTEN step-up (`active`)", async () => {
    const { gateway } = db.newGateway();
    expect((await set(gateway, signed(), "sf9-su-5")).ok).toBe(true);
    const cleared = await gateway.execute({ identity: active(), tool_id: "situations", action: "clear_autonomy_policy", parameters: { domain: "pipeline" }, idempotency_key: "sf9-su-6" });
    expect(cleared.ok).toBe(true);
    expect(await policies()).toEqual([]);
  });
});
