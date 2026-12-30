import type { WaiverRow, WaiverRules } from "./waivers.ts";

/**
 * WP-CRIT1: selvtestene (rødbevisene) bruker syntetiske filer, rader, eiere og EGEN dato, så de ikke rødner av tiden eller av vanlig fremgang i de ekte kildene.
 * De ekte kildene prøves kun av «ingen brudd», pinnene og kontrollen av at vaktene ser noe.
 */
export const SYNTHETIC_RULES: WaiverRules = { today: "2026-06-15", maxExpiry: "2027-12-31", owners: new Set(["UNASSIGNED", "WP-ZZ"]) };

/** En gyldig waiver-rad; hvert rødbevis bryter nøyaktig ett felt. */
export const syntheticWaiver = (change: Partial<WaiverRow> = {}): WaiverRow => ({ reason: "Syntetisk rad som prøver vakten selv.", owner_wp: "WP-ZZ", expires: "2026-12-31", ...change });
