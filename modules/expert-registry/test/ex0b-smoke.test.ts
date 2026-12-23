import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerVersion } from "../src/service.ts";
import { draftPack, companyScope } from "./support/fixtures.ts";
import { P_A, T_A, actorOf, registerOk, startHarness, type Harness } from "./support/harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness("ex0b-smoke");
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

describe("første kontakt med migrasjon 190", () => {
  it("registrerer en pakke og leser den tilbake", async () => {
    const r = await registerOk(h, T_A, draftPack({ expert_id: "pricing", scope: companyScope(T_A) }));
    expect(r.outcome).toBe("registered");
    expect(r.plan.version_id).toMatch(/^exv1_[a-f0-9]{64}$/);
    const again = await registerVersion(h.write, { tenant_id: T_A, draft: draftPack({ expert_id: "pricing", scope: companyScope(T_A) }), ...actorOf(P_A) });
    expect(again.ok && again.outcome).toBe("already_registered");
  });
});
