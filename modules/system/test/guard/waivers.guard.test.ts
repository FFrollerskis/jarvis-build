import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_EXPIRY, MIN_REASON, digestOf, knownOwnerWps, readConfig, todayUtc, waiverRowViolations } from "../support/waivers.ts";
import { SYNTHETIC_RULES, syntheticWaiver } from "../support/synthetic.ts";

/** WP-CRIT1: de felles waiver-reglene. Kun syntetiske rader, egen dato og egne mapper. */
const row = (change: Record<string, string> = {}): string[] => waiverRowViolations("zz", syntheticWaiver(change), SYNTHETIC_RULES);

describe("felles waiver-regler", () => {
  it("en gyldig rad går gjennom; begrunnelsen må ha minst 20 tegn", () => {
    expect(row()).toEqual([]);
    expect(row({ reason: "x".repeat(20) })).toEqual([]);
    expect(row({ reason: "x".repeat(19) })).toEqual(["waiver_reason_short:zz"]);
    expect(row({ reason: `${"x".repeat(5)}${" ".repeat(20)}` })).toEqual(["waiver_reason_short:zz"]);
    expect(MIN_REASON).toBe(20);
  });

  it("eieren må være kjent", () => {
    expect(row({ owner_wp: "WP-FINNES-IKKE" })).toEqual(["waiver_owner_unknown:zz:WP-FINNES-IKKE"]);
    expect(row({ owner_wp: "UNASSIGNED" })).toEqual([]);
  });

  it("datoen må finnes i kalenderen; utløpsdagen er siste gyldige dag; ingen rad går lenger enn taket", () => {
    expect(row({ expires: "2026-02-30" })).toEqual(["waiver_bad_date:zz:2026-02-30"]);
    expect(row({ expires: "snart" })).toEqual(["waiver_bad_date:zz:snart"]);
    expect(row({ expires: "2026-06-15" })).toEqual([]);
    expect(row({ expires: "2026-06-14" })).toEqual(["waiver_expired:zz:2026-06-14"]);
    expect(row({ expires: "2027-12-31" })).toEqual([]);
    expect(row({ expires: "2028-01-01" })).toEqual(["waiver_horizon:zz:2028-01-01"]);
    expect(MAX_EXPIRY).toBe("2027-12-31");
  });

  it("datoen er UTC-datoen, uansett klokkeslett", () => {
    expect(todayUtc(new Date("2027-01-01T00:30:00Z"))).toBe("2027-01-01");
    expect(todayUtc(new Date("2026-12-31T23:59:59Z"))).toBe("2026-12-31");
  });

  it("fingeravtrykket ser bort fra rekkefølgen, men ikke fra innholdet", () => {
    expect(digestOf(["b", "a"])).toBe(digestOf(["a", "b"]));
    expect(digestOf(["a", "c"])).not.toBe(digestOf(["a", "b"]));
  });

  it("kjente eiere hentes fra programindeksen og rutedekningen, og registre leses fra config/system", () => {
    const root = mkdtempSync(join(tmpdir(), "crit1-"));
    try {
      mkdirSync(join(root, "config", "program", "components"), { recursive: true });
      mkdirSync(join(root, "config", "owner-ui"), { recursive: true });
      mkdirSync(join(root, "config", "system"), { recursive: true });
      writeFileSync(join(root, "config", "program", "components", "zz.json"), JSON.stringify({ pending_work: [{ wp: "WP-ZZ1" }, {}] }));
      writeFileSync(join(root, "config", "owner-ui", "route-coverage.json"), JSON.stringify({ routes: [{ session: "UI1x" }, {}], families: [{ session: "MC77" }] }));
      writeFileSync(join(root, "config", "system", "zz.json"), JSON.stringify({ zz: 1 }));
      expect([...knownOwnerWps(root)].sort()).toEqual(["MC77", "UI1x", "UNASSIGNED", "WP-ZZ1"]);
      expect(readConfig<{ zz: number }>("zz.json", root)).toEqual({ zz: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
