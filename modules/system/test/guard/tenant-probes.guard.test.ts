import { describe, expect, it } from "vitest";
import { sourcedRoutes } from "../support/full-flow.ts";
import { NOT_TENANT_PROBED, PROBES, type Probe } from "../support/tenant-probes.ts";

/**
 * Vakt for kryss-tenant-sondene (XX-03): hver rute api-et monterer i kildene har en sonde, ingen sonde peker på en rute som ikke finnes, og lista over ruter som ikke kan prøves på andres data kan bare
 * krympe. En ny rute uten sonde gjør denne rød (selvtesten viser det).
 */

/** Ruter uten egen identitet å prøve med. Kan KUN krympe: en ny oppføring er en ny rute uten kryss-tenant-prøve og må begrunnes her. */
const PINNED_NOT_PROBED = [
  "/devices/challenge", "/devices/register", "/session/authorize", "/voice/session/authorize",
  "/recovery/cancel", "/recovery/confirm", "/recovery/contact/cancel",
  "/webhooks/comms/meta", "/webhooks/comms/slack", "/webhooks/comms/telnyx", "/webhooks/comms/twilio", "/webhooks/neonomics", "/webhooks/product-usage", "/webhooks/stripe", "/webhooks/vipps", "/webhooks/wallester",
  // WP-JX5a: leverandørsignert inngang; tenant avgjøres av det RINGTE nummeret (kryss-tenant prøves i telefonimodulens egne tester).
  "/webhooks/telephony/events"
] as const;

const missingProbes = (routes: Iterable<string>, probes: Readonly<Record<string, Probe>>): string[] => [...routes].filter((path) => !(path in probes)).sort();
const staleProbes = (routes: ReadonlySet<string>, probes: Readonly<Record<string, Probe>>): string[] => Object.keys(probes).filter((path) => !routes.has(path)).sort();
/** En identifisert rute uten en eneste forespørsel ville «bestå» uten å prøve noe. */
const emptyProbes = (probes: Readonly<Record<string, Probe>>): string[] => Object.entries(probes).filter(([, probe]) => probe.get === undefined && (probe.post?.length ?? 0) === 0).map(([path]) => path);

describe("kryss-tenant-sondene", () => {
  const routes = sourcedRoutes();

  it("hver rute i kildene har en sonde, og hver sonde en rute", () => {
    expect(missingProbes(routes, PROBES), "ruter uten sonde").toEqual([]);
    expect(staleProbes(routes, PROBES), "sonder uten rute").toEqual([]);
    expect(emptyProbes(PROBES), "sonder som ikke sender noe").toEqual([]);
  });

  it("lista over ruter som ikke kan prøves på andres data kan bare krympe, og hver har en grunn", () => {
    expect(Object.keys(NOT_TENANT_PROBED).filter((path) => !(PINNED_NOT_PROBED as readonly string[]).includes(path))).toEqual([]);
    for (const [path, reason] of Object.entries(NOT_TENANT_PROBED)) {
      expect(path in PROBES, path).toBe(true);
      expect(reason.length, path).toBeGreaterThan(20);
    }
  });

  it("selvtest: en ny rute, en fjernet rute og en tom sonde blir rapportert", () => {
    expect(missingProbes(new Set([...routes, "/sys-guard/new-route"]), PROBES)).toEqual(["/sys-guard/new-route"]);
    expect(staleProbes(new Set([...routes].filter((path) => path !== "/brief")), PROBES)).toEqual(["/brief"]);
    expect(emptyProbes({ "/sys-guard/empty": { auth: "grant", post: [] } })).toEqual(["/sys-guard/empty"]);
  });
});
