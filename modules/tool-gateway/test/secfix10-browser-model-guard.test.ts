import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CHAT_ACT_TIER,
  CHAT_DELEGATE_TIER,
  CHAT_READ_TIER,
  FORBIDDEN_MODEL_TOOL_IDS,
  MODEL_SURFACE_ALLOWLIST,
  MODEL_SURFACE_QUARANTINE_WRITES,
  ModelSurfaceViolationError,
  OWNER_ONLY_NAMESPACES,
  SURFACE_TOOL_GRANTS,
  assertReadOnlyModelSurface,
  curatedReadOnlyMeshTools
} from "../src/index.ts";

/**
 * WP-SECFIX10 G5 (F9-4): VAKT, ingen ny kode. Nettleserverktoeyet (`browser`) er klasse A med fri URL = en bekreftelsesfri GET til en
 * vilkaarlig offentlig vert, altsaa en mulig utvei for data i URL-en. Det kan derfor IKKE staa paa noen modellflate foer «URL som datautvei»
 * er avgjort (risikoklasse og egress-policy) i en navngitt beslutning. Skal noen aapne det, maa denne testen endres bevisst i samme PR som
 * beslutningen, og anmelderen ser det.
 */
const here = dirname(fileURLToPath(import.meta.url));
const surfaceSource = readFileSync(join(here, "..", "src", "model-tool-surface.ts"), "utf8");

describe("G5: browser er forbudt paa modellflaten til URL som datautvei er avgjort", () => {
  it("browser staar i FORBUDT-listene (modellflaten og eier-eksklusive navnerom)", () => {
    expect(FORBIDDEN_MODEL_TOOL_IDS).toContain("browser");
    expect(OWNER_ONLY_NAMESPACES.has("browser")).toBe(true);
  });

  it("ingen modellflate-oppfoering bruker browser (minimumssett, karantene-skriving, lese-, handle- og delegeringsnivaa)", () => {
    const groups: Array<[string, ReadonlyArray<{ tool_id: string }>]> = [
      ["MODEL_SURFACE_ALLOWLIST", MODEL_SURFACE_ALLOWLIST],
      ["MODEL_SURFACE_QUARANTINE_WRITES", MODEL_SURFACE_QUARANTINE_WRITES],
      ["CHAT_READ_TIER", CHAT_READ_TIER],
      ["CHAT_ACT_TIER", CHAT_ACT_TIER],
      ["CHAT_DELEGATE_TIER", CHAT_DELEGATE_TIER]
    ];
    for (const [name, entries] of groups) {
      expect(entries.filter((entry) => entry.tool_id === "browser"), name).toEqual([]);
    }
  });

  it("ingen flate har en verktoeytillatelse (SURFACE_TOOL_GRANTS) for browser", () => {
    for (const [surface, grants] of Object.entries(SURFACE_TOOL_GRANTS)) {
      expect((grants as ReadonlyArray<{ tool_id: string }>).filter((grant) => grant.tool_id === "browser"), surface).toEqual([]);
    }
  });

  it("en mesh-mapping for browser paa modellflaten feller assertReadOnlyModelSurface (mapping utenfor allowlist)", () => {
    const base = curatedReadOnlyMeshTools();
    const forged = [...base, { ...(base[0] as object), tool_id: "browser", action: "navigate", mesh_name: "browser.navigate" }] as never;
    let caught: unknown;
    try {
      assertReadOnlyModelSurface({ list: () => [] }, forged, { allowUnregistered: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelSurfaceViolationError);
    expect((caught as ModelSurfaceViolationError).violations.some((v) => v.startsWith("browser:navigate"))).toBe(true);
  });

  it("kommentaren ved FORBIDDEN_MODEL_TOOL_IDS navner blokkeringen og kravet om en navngitt beslutning", () => {
    expect(surfaceSource).toContain("BROWSER_MODEL_SURFACE_BLOCKED_UNTIL_URL_EXFIL_DECISION");
    expect(surfaceSource).toMatch(/NAVNGITT beslutning/);
    expect(surfaceSource).toMatch(/URL som(?:\s|\/\/)+datautvei/);
    // Kommentaren staar rett over oppfoeringen, ikke et annet sted i filen.
    const comment = surfaceSource.indexOf("BROWSER_MODEL_SURFACE_BLOCKED_UNTIL_URL_EXFIL_DECISION");
    const entry = surfaceSource.indexOf('"browser",', comment);
    expect(entry).toBeGreaterThan(comment);
    expect(entry - comment).toBeLessThan(1500);
  });
});
