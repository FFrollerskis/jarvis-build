import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { withTenantTransaction } from "@jarvis/core";
import { SecurityEventRejectedError, insertSecurityEvent, loadSecurityEventById, loadSecurityEventCorrelation } from "../src/security-events/store.ts";
import { createMc13aRig } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a fiks-runde 1 (review A S01 og S02): selve innsettingen (`insertSecurityEvent`) mot ekte Postgres og runtime-rollen, uten recorderen foran: den er idempotent på (tenant, event_id) (første gang `true`, deretter `false`, raden er uendret),
 * og en hendelse med en hemmelighet avvises FØR noe skrives (`secret_detected`; den lagres aldri, heller ikke redigert). Oppslagene på id og korrelasjon gir lagret rad eller null.
 */
const rig = createMc13aRig("mc13a-sti", "a500");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const { freshTenant, evt, rows, count } = rig;
const tx = <T>(tenant: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(rig.db.appPool, tenant, fn);

describe("insertSecurityEvent og oppslagene på id og korrelasjon", () => {
  it("idempotent på (tenant, event_id): første gang true, deretter false, og raden er uendret selv om innholdet er et annet (konflikten avgjøres av recorderen, ikke her)", async () => {
    const t = await freshTenant();
    const event = evt(t, { action: "class_d.deny", risk: "low", detail: { attempts: 2 } });
    expect(await tx(t, (c) => insertSecurityEvent(c, t, event))).toBe(true);
    expect(await tx(t, (c) => insertSecurityEvent(c, t, event))).toBe(false);
    expect(await tx(t, (c) => insertSecurityEvent(c, t, { ...event, risk: "high", reason: "other" }))).toBe(false);
    expect(await count("security_events", t)).toBe(1);
    expect((await rows("SELECT action, risk, reason, detail FROM security_events WHERE tenant_id = $1", [t]))[0]).toEqual({ action: "class_d.deny", risk: "low", reason: "policy_denied", detail: { attempts: 2 } });
  });

  it("samme event_id i en ANNEN tenant er en egen rad (nøkkelen er per tenant)", async () => {
    const [a, b] = [await freshTenant(), await freshTenant()];
    const event = evt(a);
    expect(await tx(a, (c) => insertSecurityEvent(c, a, event))).toBe(true);
    expect(await tx(b, (c) => insertSecurityEvent(c, b, { ...event, scope: { kind: "org", tenant_id: b } }))).toBe(true);
    expect(await count("security_events", a)).toBe(1);
    expect(await count("security_events", b)).toBe(1);
  });

  it("en hendelse med en hemmelighet avvises før noe skrives (secret_detected), og verdien står ikke i feilen", async () => {
    const t = await freshTenant();
    const tokenLike = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const event = evt(t, { actor: { kind: "person", ref: tokenLike } });
    const err = await tx(t, (c) => insertSecurityEvent(c, t, event)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecurityEventRejectedError);
    expect((err as SecurityEventRejectedError).code).toBe("secret_detected");
    expect(String((err as Error).message)).not.toContain(tokenLike);
    expect(await count("security_events", t)).toBe(0);
  });

  it("loadSecurityEventById gir den lagrede raden i kontraktens form (med lagringstid) eller null; loadSecurityEventCorrelation gir korrelasjons-id-en eller null", async () => {
    const t = await freshTenant();
    const event = evt(t, { device_ref: "d-1", detail: { attempts: 3, channel: "web" } });
    await tx(t, (c) => insertSecurityEvent(c, t, event));
    const stored = await tx(t, (c) => loadSecurityEventById(c, t, event.event_id));
    expect(stored).not.toBeNull();
    expect(stored!.event).toEqual({ ...event });
    expect(Math.abs(stored!.recorded_ms - Date.now())).toBeLessThan(60_000);
    expect(await tx(t, (c) => loadSecurityEventById(c, t, rig.uuid()))).toBeNull();
    expect(await tx(t, (c) => loadSecurityEventCorrelation(c, t, event.event_id))).toBe(event.correlation_id);
    expect(await tx(t, (c) => loadSecurityEventCorrelation(c, t, rig.uuid()))).toBeNull();
    // en annen tenant ser ikke raden (RLS), selv med riktig id
    const other = await freshTenant();
    expect(await tx(other, (c) => loadSecurityEventById(c, other, event.event_id))).toBeNull();
    expect(await tx(other, (c) => loadSecurityEventCorrelation(c, other, event.event_id))).toBeNull();
  });
});
