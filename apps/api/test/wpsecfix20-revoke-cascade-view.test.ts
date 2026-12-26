import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { productionToolDefinitions } from "./support/production-tools.ts";

/**
 * WP-SECFIX20: eieren ser at tilbakekall av en enhet tar med seg enhetene som er lagt til ved godkjenning fra den - i bekreftelsesvinduet FØR handlingen, i verktøytekstene og i resultatet etterpå.
 * Dashbordets ekte funksjoner hentes ut av HTML-kilden og kjøres i en vm mot en liten DOM-fake (ingen DOM-motor i testmiljøet).
 */
const CASCADE = "lagt til ved godkjenning fra den";
const dashboard = readFileSync(fileURLToPath(new URL("../../web/dashboard.html", import.meta.url)), "utf8");

class FakeEl {
  textContent = "";
  className = "";
  value = "";
  disabled = false;
  style: Record<string, string> = {};
  readonly htmlWrites: string[] = [];
  private readonly listeners: Record<string, Array<() => void>> = {};
  readonly classList = { add: (): void => undefined, remove: (): void => undefined };
  set innerHTML(v: string) { this.htmlWrites.push(v); }
  addEventListener(ev: string, fn: () => void): void { (this.listeners[ev] ??= []).push(fn); }
  removeEventListener(ev: string, fn: () => void): void { this.listeners[ev] = (this.listeners[ev] ?? []).filter((x) => x !== fn); }
  click(): void { for (const fn of [...(this.listeners["click"] ?? [])]) fn(); }
}

function page(mutationData: unknown) {
  const start = dashboard.indexOf("const ACTION_META = {");
  const end = dashboard.indexOf("// Remediering del 2 (JARVIS-066)", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const elements = new Map<string, FakeEl>();
  const byId = (id: string): FakeEl => {
    const found = elements.get(id) ?? new FakeEl();
    elements.set(id, found);
    return found;
  };
  const calls: Array<[string, Record<string, unknown>]> = [];
  const context = vm.createContext({
    document: { getElementById: byId },
    mutateExecutive: async (action: string, parameters: Record<string, unknown>) => {
      calls.push([action, parameters]);
      return mutationData;
    },
    loadAll: async () => undefined
  });
  vm.runInContext(dashboard.slice(start, end), context);
  const result = new FakeEl();
  const run = (action: string): Promise<void> => vm.runInContext("(r, a) => runExecutiveMutation(a, { device_id: 'dev-x', reason: 'test' }, r, null)", context)(result, action) as Promise<void>;
  return { byId, calls, result, run };
}

const EVIL = '<img src=x onerror="alert(1)">';

describe("dashbordet: tilbakekall av enhet", () => {
  it("bekreftelsesvinduet sier FØR handlingen at enheter lagt til ved godkjenning tas med; etterpå listes de i resultatet (kun ren tekst)", async () => {
    const p = page({ tenant_id: "t", device_id: "dev-x", revoked_grants: 1, also_revoked_device_ids: ["dev-watch", EVIL] });
    const done = p.run("revoke_device");
    expect(p.byId("confirm-desc").textContent).toContain(CASCADE);
    expect(p.byId("confirm-rollback").textContent).toContain("enhetene som tas med");
    expect(p.calls).toEqual([]);
    p.byId("confirm-ok").click();
    await done;
    expect(p.calls).toEqual([["revoke_device", { device_id: "dev-x", reason: "test" }]]);
    expect(p.result.textContent).toBe(`OK. Også tilbakekalt (lagt til ved godkjenning fra den, og videre i kjeden): dev-watch, ${EVIL}`);
    expect(p.result.htmlWrites).toEqual([]);
  });

  it.each([
    ["ingen enheter kom med", { tenant_id: "t", device_id: "dev-x", revoked_grants: 0 }],
    ["tom liste", { also_revoked_device_ids: [] }],
    ["intet data", undefined],
    ["feil type", { also_revoked_device_ids: "dev-watch" }]
  ])("%s: resultatet er bare OK.", async (_title, data) => {
    const p = page(data);
    const done = p.run("revoke_device");
    p.byId("confirm-ok").click();
    await done;
    expect(p.result.textContent).toBe("OK.");
  });

  it("avbrutt: ingenting sendes, resultatet er urørt", async () => {
    const p = page({ also_revoked_device_ids: ["dev-watch"] });
    const done = p.run("revoke_device");
    p.byId("confirm-cancel").click();
    await done;
    expect(p.calls).toEqual([]);
    expect(p.result.textContent).toBe("");
  });
});

describe("verktøytekstene (chat, tale og kontrollsenter) sier at kaskaden finnes", () => {
  const defs = productionToolDefinitions();
  it.each(["executive", "owner_controls"])("%s.revoke_device: beskrivelsen og angre-teksten nevner enhetene som tas med, og resultatfeltet", (toolId) => {
    const def = defs.find((d) => d.tool_id === toolId && d.action === "revoke_device");
    expect(def?.description).toContain(CASCADE);
    expect(def?.description).toContain("also_revoked_device_ids");
    expect(def?.description).not.toContain("ÉN navngitt enhet");
    expect(def?.rollback_procedure).toContain("enhetene som tas med");
  });
});
