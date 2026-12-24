import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OWNER_UI_SURFACE_IDS } from "../src/owner-ui/contract.ts";
import { OWNER_UI_FLAG, OWNER_UI_SURFACES_FLAG, parseOwnerUiFlags } from "../src/owner-ui/flags.ts";

/**
 * WP-UI1 (UI1a): flaggparseren er FAIL-CLOSED. Hovedbryteren slår flaten på KUN med den eksakte verdien `on`; flatelisten er eksplisitt (tom = ingen flate, ingen `*`/`all`, ukjent id ignoreres og meldes); uten hovedbryteren leses
 * ikke flatelisten. Parseren er ren: miljøet er en parameter, filen nevner aldri prosessmiljøet.
 */
const on = (extra: Record<string, string | undefined> = {}) => parseOwnerUiFlags({ [OWNER_UI_FLAG]: "on", ...extra });

describe("hovedbryteren JARVIS_OWNER_UI: kun eksakt `on` slår flaten på", () => {
  it("usatt, tom og `off` er AV uten at noe meldes som ugyldig", () => {
    for (const env of [{}, { [OWNER_UI_FLAG]: "" }, { [OWNER_UI_FLAG]: "off" }, { [OWNER_UI_FLAG]: undefined }]) {
      expect(parseOwnerUiFlags({ ...env, [OWNER_UI_SURFACES_FLAG]: "situations" }), JSON.stringify(env)).toEqual({ enabled: false, surfaces: [], unknown_surface_ids: [], invalid_flag: false });
    }
  });

  it("alle andre verdier er AV og meldes som ugyldige (aldri en stille aktivering): ON, On, true, 1, yes, ` on `, on\\n, enabled", () => {
    for (const value of ["ON", "On", "true", "1", "yes", " on ", "on\n", "enabled", "onn", "of"]) {
      const flags = parseOwnerUiFlags({ [OWNER_UI_FLAG]: value, [OWNER_UI_SURFACES_FLAG]: "situations" });
      expect(flags.enabled, JSON.stringify(value)).toBe(false);
      expect(flags.invalid_flag, JSON.stringify(value)).toBe(true);
      expect(flags.surfaces, JSON.stringify(value)).toEqual([]);
    }
  });

  it("eksakt `on` er PÅ", () => {
    expect(on().enabled).toBe(true);
    expect(on().invalid_flag).toBe(false);
  });
});

describe("flatelisten JARVIS_OWNER_UI_SURFACES: eksplisitt, lukket og uten jokertegn", () => {
  it("tom eller usatt liste = INGEN flate (siden viser «ingen flater aktivert»)", () => {
    expect(on().surfaces).toEqual([]);
    expect(on({ [OWNER_UI_SURFACES_FLAG]: "" }).surfaces).toEqual([]);
    expect(on({ [OWNER_UI_SURFACES_FLAG]: " , ,, " })).toMatchObject({ surfaces: [], unknown_surface_ids: [] });
  });

  it("kjente id-er kommer i kontraktens rekkefølge uten duplikater, med mellomrom tillatt rundt id-ene", () => {
    expect(on({ [OWNER_UI_SURFACES_FLAG]: "situations" }).surfaces).toEqual(["situations"]);
    expect(on({ [OWNER_UI_SURFACES_FLAG]: " situations , situations " }).surfaces).toEqual(["situations"]);
    for (const id of OWNER_UI_SURFACE_IDS) expect(on({ [OWNER_UI_SURFACES_FLAG]: id }).surfaces).toEqual([id]);
  });

  it("`*`, `all` og en id med feil store/små bokstaver finnes ikke: ingen flate, og oppføringen meldes som ukjent", () => {
    for (const value of ["*", "all", "ALL", "Situations", "SITUATIONS", "situation", "situations*", "situations;all"]) {
      const flags = on({ [OWNER_UI_SURFACES_FLAG]: value });
      expect(flags.surfaces, value).toEqual([]);
      expect(flags.unknown_surface_ids.length, value).toBe(1);
    }
  });

  it("en ukjent id ved siden av en kjent ignoreres og meldes; meldingen er kun synlig ASCII og avkortet", () => {
    const flags = on({ [OWNER_UI_SURFACES_FLAG]: `situations,${"x".repeat(100)},rom${String.fromCharCode(0x200b)}kode` });
    expect(flags.surfaces).toEqual(["situations"]);
    expect(flags.unknown_surface_ids).toHaveLength(2);
    for (const reported of flags.unknown_surface_ids) {
      expect(reported.length).toBeLessThanOrEqual(40);
      expect(reported).toMatch(/^[\x21-\x7e]+$/);
    }
  });

  it("listen er avgrenset: maks 50 oppføringer vurderes og maks 20 ukjente meldes", () => {
    const many = Array.from({ length: 80 }, (_, i) => `ukjent${i}`).join(",");
    const flags = on({ [OWNER_UI_SURFACES_FLAG]: many });
    expect(flags.unknown_surface_ids).toHaveLength(20);
    // en kjent id etter de 50 første vurderes ikke (listen er avkortet)
    expect(on({ [OWNER_UI_SURFACES_FLAG]: `${Array.from({ length: 50 }, (_, i) => `u${i}`).join(",")},situations` }).surfaces).toEqual([]);
  });

  it("uten hovedbryteren leses ikke flatelisten (ingen ukjente meldes, ingen flate)", () => {
    expect(parseOwnerUiFlags({ [OWNER_UI_SURFACES_FLAG]: "situations,ukjent" })).toEqual({ enabled: false, surfaces: [], unknown_surface_ids: [], invalid_flag: false });
  });
});

describe("kilden", () => {
  it("flags.ts er ren: nevner aldri prosessmiljøet, og flaggnavnene er de to navngitte", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/owner-ui/flags.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/\bprocess\b/);
    expect(OWNER_UI_FLAG).toBe("JARVIS_OWNER_UI");
    expect(OWNER_UI_SURFACES_FLAG).toBe("JARVIS_OWNER_UI_SURFACES");
  });
});
