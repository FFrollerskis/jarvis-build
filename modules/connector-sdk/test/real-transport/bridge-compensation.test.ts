import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCloudflareWorld, createGithubWorld, type GithubWorld, type ProviderWorld, type WorldRequest } from "../../src/testing.ts";
import { cloudflareRecipe } from "./cloudflare-recipe.ts";
import { githubRecipe } from "./github-recipe.ts";
import { buildBridge, identities, startBridgeDatabase, type BridgeDatabase } from "./support.ts";

/**
 * WP-I2a: to regler i broens flyt som kittet ikke fanger alene.
 *  - Test-arrangementet (`world.provision()`, som gjenskaper eksempelmål en tidligere handling forbrukte) skjer FØR en ny operasjon, aldri før en kompensasjon: ellers ville kompensasjonen reversere en tilstand
 *    arrangementet allerede hadde endret, og et bevis om gjenoppretting ville ikke lenger beskrive gjenoppretting.
 *  - Forsinket svar ETTER effekten (`slow` + `after`) gjelder en skriving. En lesing har ingen effekt å vente på og svarer normalt (ellers ville preflight-lesingen selv gå ut på tid og skjule skrivingen).
 */

/** En verden som teller `provision()`-kall. */
function counting<W extends ProviderWorld>(inner: W): { world: W; provisions: () => number } {
  let provisions = 0;
  return { world: { ...inner, provision: () => { provisions += 1; inner.provision(); } }, provisions: () => provisions };
}

/** Venter på `promise`, men gir `fallback` etter `ms`: en test som feiler skal feile raskt, ikke henge på en flight som venter på en klokke ingen flytter. */
async function within<T, F>(promise: Promise<T>, fallback: F, ms = 5_000): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<F>((resolve) => { timer = setTimeout(() => { resolve(fallback); }, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

describe("broens flyt: kompensasjon provisjonerer ikke, og forsinket svar etter effekt gjelder bare skriving", () => {
  let db: BridgeDatabase;
  beforeAll(async () => { db = await startBridgeDatabase(); }, 300_000);
  afterAll(async () => { await db?.stop(); }, 120_000);

  it("GitHub: provisjoneringen skjer før den nye operasjonen, ikke før kompensasjonen, og tilstanden er gjenopprettet", async () => {
    const counted = counting(createGithubWorld());
    const { bridge } = await buildBridge(db, githubRecipe(counted.world), "default");
    const adapter = bridge.adapter;
    const key = "key-compensation-github";
    const before = adapter.snapshot();
    const deleted = await adapter.invoke({ action: "github.delete_branch", parameters: adapter.sampleParameters("github.delete_branch"), idempotency_key: key, identity: identities.owner });
    expect(deleted.ok).toBe(true);
    expect(adapter.snapshot()).not.toEqual(before);
    const afterInvoke = counted.provisions();
    // Forutsetning: den nye operasjonen provisjonerte (ellers kunne telleren ikke vise noe).
    expect(afterInvoke).toBeGreaterThan(0);
    expect(await adapter.compensate("github.delete_branch", key)).toEqual({ restored: true });
    expect(counted.provisions()).toBe(afterInvoke);
    expect(adapter.snapshot()).toEqual(before);
  }, 120_000);

  it("Cloudflare: samme regel (oppretting reverseres av sletting uten provisjonering)", async () => {
    const counted = counting(createCloudflareWorld());
    const { bridge } = await buildBridge(db, cloudflareRecipe(counted.world), "default");
    const adapter = bridge.adapter;
    const key = "key-compensation-cloudflare";
    const before = adapter.snapshot();
    const created = await adapter.invoke({ action: "cloudflare.create_dns_record", parameters: adapter.sampleParameters("cloudflare.create_dns_record"), idempotency_key: key, identity: identities.owner });
    expect(created.ok).toBe(true);
    expect(adapter.snapshot()).not.toEqual(before);
    const afterInvoke = counted.provisions();
    expect(afterInvoke).toBeGreaterThan(0);
    expect(await adapter.compensate("cloudflare.create_dns_record", key)).toEqual({ restored: true });
    expect(counted.provisions()).toBe(afterInvoke);
    expect(adapter.snapshot()).toEqual(before);
  }, 120_000);

  it("en lesing med forsinket svar etter effekten svarer normalt og venter ikke på klokken (bare en skriving venter)", async () => {
    const { bridge } = await buildBridge(db, githubRecipe(), "default");
    const adapter = bridge.adapter;
    adapter.injectFault({ kind: "slow", ms: 60_000, effect: "after" });
    try {
      const read = adapter.invoke({ action: "github.read_repo_meta", parameters: adapter.sampleParameters("github.read_repo_meta"), identity: identities.owner });
      const outcome = await within(read, "ventet_pa_klokken" as const);
      expect(outcome).toMatchObject({ ok: true });
    } finally {
      adapter.injectFault(null);
      await adapter.clock.advance(120_000);
    }
  }, 120_000);

  it("en HEAD-forespørsel fra en lesing er også en lesing: den svarer normalt under forsinket svar etter effekten", async () => {
    const inner = createGithubWorld();
    let head = "ikke_kalt";
    let probed = false;
    const world: GithubWorld = {
      ...inner,
      handle: async (request: WorldRequest) => {
        if (request.method === "HEAD") return { status: 200, body: "" };
        if (!probed) {
          probed = true;
          const attempt = globalThis.fetch(`https://api.github.com/repos/${inner.fixtures.repo}`, { method: "HEAD" }).then((r) => `status ${r.status}`, (e: unknown) => `kast ${(e as Error).message}`);
          head = await within(attempt, "ventet_pa_klokken");
        }
        return inner.handle(request);
      }
    };
    const { bridge } = await buildBridge(db, githubRecipe(world), "default");
    const adapter = bridge.adapter;
    adapter.injectFault({ kind: "slow", ms: 60_000, effect: "after" });
    try {
      const read = adapter.invoke({ action: "github.read_repo_meta", parameters: adapter.sampleParameters("github.read_repo_meta"), identity: identities.owner });
      const outcome = await within(read, "ventet_pa_klokken" as const);
      expect(head).toBe("status 200");
      expect(outcome).toMatchObject({ ok: true });
    } finally {
      adapter.injectFault(null);
      await adapter.clock.advance(120_000);
    }
  }, 120_000);
});
