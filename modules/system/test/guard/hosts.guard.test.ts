import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../src/paths.ts";
import { NON_EGRESS_HOSTS, VENDOR_HOSTS } from "../../src/world/hosts.ts";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, VENDOR_REGISTRARS } from "../../src/world/vendors/index.ts";

/**
 * Ratchet: antall kjente leverandørverter som fortsatt MANGLER en FakeWorld-fake. Kan kun gå ned (en ny fake setter `vendor` i hosts.ts
 * og senker tallet her i samme commit). Å heve tallet krever en bevisst beslutning. Testen under bruker `toBe`, ikke `<=`: reell fremgang
 * MÅ senke tallet her, så luften ikke blir stående igjen som plass for en senere regresjon.
 */
const UNFAKED_HOSTS_MAX = 45;

function productionSourceFiles(): string[] {
  const roots: string[] = [join(REPO_ROOT, "apps", "api", "src"), join(REPO_ROOT, "apps", "voice-gateway", "src"), join(REPO_ROOT, "apps", "browser-gateway", "src")];
  for (const group of ["modules", "packages"]) {
    // modules/system er harnessen selv (har egne «.invalid»-verter), ikke produksjonskode.
    for (const name of readdirSync(join(REPO_ROOT, group))) if (!(group === "modules" && name === "system")) roots.push(join(REPO_ROOT, group, name, "src"));
  }
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist") continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts")) files.push(path);
    }
  };
  for (const root of roots) if (existsSync(root)) walk(root);
  return files;
}

describe("hosts: FakeWorld-leverandørene og vert-tabellen stemmer", () => {
  it("hver registrert leverandør eier nøyaktig verter som står i VENDOR_HOSTS med samme id, og omvendt", async () => {
    const world = await FakeWorld.start();
    try {
      registerAllVendors(world);
      const claimed = new Map<string, string>();
      for (const vendor of world.vendors()) for (const host of vendor.hosts) claimed.set(host, vendor.id);
      for (const [host, vendorId] of claimed) {
        expect(VENDOR_HOSTS[host]?.vendor, `${host} er ikke (riktig) klassifisert i VENDOR_HOSTS`).toBe(vendorId);
      }
      for (const [host, known] of Object.entries(VENDOR_HOSTS)) {
        if (known.vendor !== null) expect(claimed.get(host), `${host} er lovet til «${known.vendor}» men ingen registrert leverandør eier den`).toBe(known.vendor);
      }
      expect(Object.keys(VENDOR_REGISTRARS).sort()).toEqual(world.vendors().map((v) => v.id).sort());
    } finally {
      await world.stop();
    }
  });

  it("ingen vert er både ekte leverandørvert og «ikke-utgående»", () => {
    for (const host of NON_EGRESS_HOSTS) expect(VENDOR_HOSTS[host], host).toBeUndefined();
  });

  it("hver vert som står som URL-literal i produksjonskoden er klassifisert (leverandørvert eller ikke-utgående)", () => {
    const literal = /["'`]https?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?=[/:"'`?#$\s]|$)/gi;
    const unclassified = new Map<string, string>();
    for (const file of productionSourceFiles()) {
      for (const match of readFileSync(file, "utf8").matchAll(literal)) {
        const host = (match[1] as string).toLowerCase();
        if (VENDOR_HOSTS[host] === undefined && !NON_EGRESS_HOSTS.includes(host) && !unclassified.has(host)) unclassified.set(host, file.replace(`${REPO_ROOT}/`, ""));
      }
    }
    expect(
      [...unclassified].map(([host, file]) => `${host} (${file})`),
      "ny ekstern vert i produksjonskoden: klassifiser den i modules/system/src/world/hosts.ts (VENDOR_HOSTS med vendor:null til en fake finnes, eller NON_EGRESS_HOSTS hvis det ikke er et kall)"
    ).toEqual([]);
  });

  it("ratchet: antall verter uten fake er nøyaktig det pinnede tallet (kan bare gå ned, og fremgang må senke pinnen)", () => {
    const unfaked = Object.values(VENDOR_HOSTS).filter((h) => h.vendor === null).length;
    expect(unfaked, "antall verter uten fake endret seg: en ny fake MÅ senke UNFAKED_HOSTS_MAX i samme commit; en økning krever en bevisst beslutning").toBe(UNFAKED_HOSTS_MAX);
  });
});
