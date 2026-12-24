import dns from "node:dns";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { createGithubWorld, type GithubWorld, type WorldRequest } from "../../src/testing.ts";
import { githubRecipe } from "./github-recipe.ts";
import { buildBridge, identities, startBridgeDatabase, type BridgeDatabase } from "./support.ts";

/**
 * WP-I2a: broen åpner aldri en ekte forbindelse. Et kall tjenes av den falske leverandøren BARE når vert, skjema og port alle er registrert (`https` på standardporten, eller en eksplisitt registrert port); alt annet er et brudd som
 * kaster (aldri et svar, så en transport ikke kan tolke det som en 404) og som aldri når verdenen. En uavhengig spion på `net` og `dns` viser at ingenting forsøker å forlate prosessen (databasetrafikken mot loopback regnes ikke).
 * Kallene gjøres inne fra verdenen: verdenen kjører i flightens kontekst, akkurat som en transport, så kallene går gjennom samme avlytting som transportens egne.
 */

const REPO = createGithubWorld().fixtures.repo;
const READ = { action: "github.read_repo_meta", parameters: { repo: REPO } as Record<string, JsonValue>, identity: identities.owner };

interface ProbeWorld {
  world: GithubWorld;
  /** Utfallet av hvert kall verdenen gjorde, i rekkefølge: `<url> -> <status>` eller `<url> -> kast <melding>`. */
  results: string[];
}

/** En verden som, ved første forespørsel fra transporten, selv kaller global fetch mot `targets` og noterer utfallet, før den svarer som vanlig. Kall til registrerte endepunkter går gjennom verdenens vanlige håndtering. */
function probeWorld(targets: ReadonlyArray<string | URL | Request>, options: { hosts?: string[] } = {}): ProbeWorld {
  const inner = createGithubWorld();
  const results: string[] = [];
  let probing = false;
  const world: GithubWorld = {
    ...inner,
    ...(options.hosts !== undefined ? { hosts: options.hosts } : {}),
    handle: async (request: WorldRequest) => {
      if (probing) return inner.handle(request);
      probing = true;
      try {
        for (const target of targets) {
          const label = typeof target === "string" ? target : target instanceof URL ? target.toString() : target.url;
          try {
            const response = await globalThis.fetch(target as never);
            results.push(`${label} -> ${response.status}`);
          } catch (e) {
            results.push(`${label} -> kast ${(e as Error).message}`);
          }
        }
      } finally {
        probing = false;
      }
      return inner.handle(request);
    }
  };
  return { world, results };
}

describe("broen tjener bare registrert vert, skjema og port, og åpner aldri en ekte forbindelse", () => {
  let db: BridgeDatabase;
  const attempts: string[] = [];
  const originalConnect = net.Socket.prototype.connect;
  const originalLookup = dns.lookup;

  beforeAll(async () => {
    db = await startBridgeDatabase();
    // Spionene settes ETTER at databasen er oppe: loopback (databasen) og unix-sockets regnes ikke, alt annet er et forsøk på å forlate prosessen.
    (net.Socket.prototype as { connect: unknown }).connect = function patched(this: net.Socket, ...args: unknown[]) {
      const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
      const options = (typeof first === "object" && first !== null ? first : { port: first, host: args[1] }) as { host?: string; port?: unknown; path?: string };
      const host = String(options.host ?? options.path ?? "");
      if (!(host === "127.0.0.1" || host === "localhost" || host === "::1" || options.path !== undefined)) attempts.push(`net.connect ${host}:${String(options.port)}`);
      return (originalConnect as (...a: unknown[]) => unknown).apply(this, args);
    };
    (dns as { lookup: unknown }).lookup = function patched(name: string, ...rest: unknown[]) {
      if (!(name === "localhost" || name === "127.0.0.1" || name === "::1")) attempts.push(`dns.lookup ${name}`);
      return (originalLookup as (...a: unknown[]) => unknown)(name, ...rest);
    };
  }, 300_000);
  afterAll(async () => {
    (net.Socket.prototype as { connect: unknown }).connect = originalConnect;
    (dns as { lookup: unknown }).lookup = originalLookup;
    await db?.stop();
  }, 120_000);

  async function withSentinel(run: (sentinel: ReturnType<typeof vi.fn>) => Promise<void>): Promise<void> {
    const sentinel = vi.fn(async () => { throw new Error("real_fetch_reached"); });
    vi.stubGlobal("fetch", sentinel);
    attempts.length = 0;
    try {
      await run(sentinel);
      expect(sentinel).not.toHaveBeenCalled();
      expect(attempts).toEqual([]);
      expect(globalThis.fetch).toBe(sentinel);
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("uregistrert vert, skjema eller port kaster og gir brudd (aldri et svar), og den registrerte verten tjenes også med store bokstaver", async () => {
    await withSentinel(async () => {
      const probe = probeWorld([
        "https://api.github.com.evil.invalid/", "https://xapi.github.com/", "https://evilapi.github.com/", "https://notapi.github.com:8443/", "http://api.github.com/",
        "https://API.GITHUB.COM:8443/", "https://api.github.com./", "https://api.github.com@evil.invalid/", "http://192.0.2.1/", "https://203.0.113.5/", "http://198.51.100.9:8080/p",
        new URL("https://u1.invalid/"), new Request("https://u2.invalid/"),
        `https://API.GITHUB.COM/repos/${REPO}`
      ]);
      const { bridge } = await buildBridge(db, githubRecipe(probe.world), "default");
      const result = await bridge.adapter.invoke(READ);
      expect(result.ok).toBe(true);
      const refused = (label: string): string => `kast real_transport_bridge_unregistered_host:${label}`;
      expect(probe.results).toEqual([
        `https://api.github.com.evil.invalid/ -> ${refused("api.github.com.evil.invalid")}`,
        `https://xapi.github.com/ -> ${refused("xapi.github.com")}`,
        `https://evilapi.github.com/ -> ${refused("evilapi.github.com")}`,
        `https://notapi.github.com:8443/ -> ${refused("https://notapi.github.com:8443")}`,
        `http://api.github.com/ -> ${refused("http://api.github.com")}`,
        `https://API.GITHUB.COM:8443/ -> ${refused("https://api.github.com:8443")}`,
        `https://api.github.com./ -> ${refused("api.github.com.")}`,
        `https://api.github.com@evil.invalid/ -> ${refused("evil.invalid")}`,
        `http://192.0.2.1/ -> ${refused("http://192.0.2.1")}`,
        `https://203.0.113.5/ -> ${refused("203.0.113.5")}`,
        `http://198.51.100.9:8080/p -> ${refused("http://198.51.100.9:8080")}`,
        `https://u1.invalid/ -> ${refused("u1.invalid")}`,
        `https://u2.invalid/ -> ${refused("u2.invalid")}`,
        `https://API.GITHUB.COM/repos/${REPO} -> 200`
      ]);
      expect(bridge.violations()).toEqual([
        "GET api.github.com.evil.invalid", "GET xapi.github.com", "GET evilapi.github.com", "GET https://notapi.github.com:8443", "GET http://api.github.com", "GET https://api.github.com:8443",
        "GET api.github.com.", "GET evil.invalid", "GET http://192.0.2.1", "GET 203.0.113.5", "GET http://198.51.100.9:8080", "GET u1.invalid", "GET u2.invalid"
      ]);
      // Bare transportens egen forespørsel og det registrerte kallet nådde verdenen; ingen av de avviste.
      expect(bridge.requestLog().filter((r) => r.status !== null)).toHaveLength(2);
      expect(bridge.adapter.providerCalls?.()).toBe(2);
      // De avviste forespørslene står i loggen uten status, med bare verten (aldri sti, søk eller brukerinfo i vertsfeltet).
      expect(bridge.requestLog().filter((r) => r.status === null).map((r) => r.host)).toEqual([
        "api.github.com.evil.invalid", "xapi.github.com", "evilapi.github.com", "notapi.github.com", "api.github.com", "api.github.com", "api.github.com.", "evil.invalid",
        "192.0.2.1", "203.0.113.5", "198.51.100.9", "u1.invalid", "u2.invalid"
      ]);
    });
  }, 120_000);

  it("et eksplisitt registrert endepunkt (vert:port) tjenes bare på den porten, og en port-registrering registrerer ikke standardporten", async () => {
    await withSentinel(async () => {
      const probe = probeWorld([`https://api.github.com:8443/repos/${REPO}`, `https://api.github.com:9443/repos/${REPO}`, `http://api.github.com:8443/repos/${REPO}`], { hosts: ["api.github.com", "api.github.com:8443"] });
      const { bridge } = await buildBridge(db, githubRecipe(probe.world), "default");
      expect((await bridge.adapter.invoke(READ)).ok).toBe(true);
      const refused = (label: string): string => `kast real_transport_bridge_unregistered_host:${label}`;
      expect(probe.results).toEqual([
        `https://api.github.com:8443/repos/${REPO} -> 200`,
        `https://api.github.com:9443/repos/${REPO} -> ${refused("https://api.github.com:9443")}`,
        `http://api.github.com:8443/repos/${REPO} -> ${refused("http://api.github.com:8443")}`
      ]);

      const portOnly = probeWorld([], { hosts: ["api.github.com:8443"] });
      const built = await buildBridge(db, githubRecipe(portOnly.world), "default");
      expect((await built.bridge.adapter.invoke(READ)).ok).toBe(false);
      expect(built.bridge.violations()).toEqual(["GET api.github.com"]);
    });
  }, 120_000);
});
