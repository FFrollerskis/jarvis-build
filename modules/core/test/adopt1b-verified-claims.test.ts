import { describe, expect, it } from "vitest";
import { loadEnv, mapLine, mutate } from "./fixtures/adopt1b-doc-lib.ts";
import { LEDGER_STATUSES, verifiedClaims, verifiedProblems } from "./fixtures/adopt1b-registers-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F14; ADR-001 §2.4): `VERIFIED` betyr runtime-bevis på gjeldende kode, lenket. Lukkingsmatrisen har en vakt for dette (wpj-closure-matrix); funnregisteret, OWNER_ACTIONS, PROJECT_STATUS,
 * PROGRAM_CONFLICTS, CLAUDE.md og de nyeste D-radene hadde ingen, så «Ingenting er VERIFIED» kunne bli «Alt er VERIFIED» uten at noe feller. Vakten feller en PÅSTAND om `VERIFIED` (en statuscelle, eller
 * «<noe> er/blir/var VERIFIED») som ikke er avkreftet («Ingenting er VERIFIED», «NOT VERIFIED», «ikke VERIFIED») og ikke har et artefakt i samme linje (docs/evidence/ eller en https-lenke).
 * Funnregisteret får i tillegg et lukket statusordforråd, artefakt i «Runtime-bevis» for en VERIFIED-rad og kodebevis for en CODE_FIXED-rad.
 */
const env = loadEnv();
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

describe("VERIFIED-vakt: ingen påstand om VERIFIED uten artefakt (WP-ADOPT1b)", () => {
  it("de virkelige dokumentene har ingen VERIFIED-påstand uten artefakt, funnregisteret bruker bare kjente statusord, og ærlighetslinjen står", () => {
    expect(verifiedProblems(env)).toEqual([]);
  });

  it("statusordforrådet er ADR-001 §2.4 pluss de to historiske ordene (PARTIAL, RESTORE_VERIFISERT) og §7.4", () => {
    expect(LEDGER_STATUSES).toContain("PARTIAL");
    expect(LEDGER_STATUSES).toContain("GOVERNING_INPUT_HELD_EXTERNALLY");
    for (const w of ["OPEN", "CONTAINED", "CODE_FIXED", "DEPLOYED_UNVERIFIED", "VERIFIED", "BLOCKED_EXTERNAL", "MISSING_GOVERNING_INPUT", "DEFERRED"]) expect(LEDGER_STATUSES).toContain(w);
  });
});

describe("VERIFIED-vakt: hva er en påstand (enhetstester av skanneren)", () => {
  const claims = (s: string): number => verifiedClaims(s).length;

  it("avkreftelser er alltid lov: «Ingenting er VERIFIED», «NOT VERIFIED», «ikke VERIFIED», «ingen rad er VERIFIED»", () => {
    expect(claims("**Ingenting er `VERIFIED`:** ingen NAS-kjøring")).toBe(0);
    expect(claims("og ingenting er `VERIFIED` før det er kjørt")).toBe(0);
    expect(claims("alt er `NOT_VERIFIED` mot NAS")).toBe(0);
    expect(claims("Ikke alt er VERIFIED")).toBe(0);
    expect(claims("Ingen rad er `VERIFIED` av dette.")).toBe(0);
    expect(claims("`IMPLEMENTED_SAFE_DEFAULT` er ikke `VERIFIED` (ADR-001 §2.4)")).toBe(0);
  });

  it("regelen er ikke en påstand: «en rad blir VERIFIED først når en evidensfil er lenket»", () => {
    expect(claims("Porten endrer ingen rad: en rad blir `VERIFIED` først når en evidensfil er lenket.")).toBe(0);
  });

  it("en påstand felles: «Alt er VERIFIED», «status VERIFIED», og en statuscelle `VERIFIED`", () => {
    expect(claims("- **Alt er `VERIFIED`:** NAS-kjøring gjort")).toBe(1);
    expect(claims("Noe er VERIFIED mot NAS")).toBe(1);
    expect(claims("ikke deployet, men alt er VERIFIED")).toBe(1);
    expect(claims("| JARVIS-900 | P2 | funn | Del 1 | `VERIFIED` | kode | test | — | PR | Rest |")).toBe(1);
  });
});

describe("VERIFIED-vakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("«Ingenting er VERIFIED» byttet med «Alt er VERIFIED» i PROJECT_STATUS felles", () => {
    const p = verifiedProblems(mutate(env, "status", "- **Ingenting er `VERIFIED`:**", "- **Alt er `VERIFIED`:**"));
    expect(mentions(p, "PROJECT_STATUS")).toBe(true);
    expect(mentions(p, "påstår VERIFIED uten artefakt")).toBe(true);
  });

  it("ærlighetslinjen i PROJECT_STATUS helt fjernet felles (kanarifugl)", () => {
    const gone = mutate(mutate(env, "status", "- **Ingenting er `VERIFIED`:**", "- **Status:**"), "status", "Ingenting er `VERIFIED`. Seks", "Alt gjenstår. Seks");
    expect(mentions(verifiedProblems(gone), "har mistet ærlighetslinjen")).toBe(true);
  });

  it("en påstand med artefakt i samme linje er lov (docs/evidence/ eller https)", () => {
    const ok = mutate(env, "status", "- **Ingenting er `VERIFIED`:**", "- **Alt er `VERIFIED`** (docs/evidence/nas-2026-12-20.md):");
    expect(verifiedProblems(ok).filter((p) => p.startsWith("PROJECT_STATUS"))).toEqual([]);
  });

  it("OWNER_ACTIONS, PROGRAM_CONFLICTS og CLAUDE.md: en ny påstand «Alt er VERIFIED» felles", () => {
    expect(mentions(verifiedProblems(mutate(env, "owner", "## 1. Gjør først", "Alt er `VERIFIED`.\n\n## 1. Gjør først")), "OWNER_ACTIONS")).toBe(true);
    expect(mentions(verifiedProblems(mutate(env, "conflicts", "## 1. Hva registeret er", "Alt er `VERIFIED`.\n\n## 1. Hva registeret er")), "PROGRAM_CONFLICTS")).toBe(true);
    expect(mentions(verifiedProblems(mutate(env, "claude", "## Prosjektstatus", "Alt er `VERIFIED`.\n\n## Prosjektstatus")), "CLAUDE.md")).toBe(true);
  });

  it("funnregisteret: BLOCKED_EXTERNAL byttet med VERIFIED (uten artefakt) felles, og med artefakt må toppteksten endres", () => {
    const flipped = mapLine(env, "ledger", "| JARVIS-177 |", (l) => l.replace("| `BLOCKED_EXTERNAL` |", "| `VERIFIED` |"));
    const p = verifiedProblems(flipped);
    expect(mentions(p, "JARVIS-177")).toBe(true);
    expect(mentions(p, "VERIFIED uten artefakt i «Runtime-bevis»")).toBe(true);
    const withEvidence = mapLine(flipped, "ledger", "| JARVIS-177 |", (l) => l.replace("| — |", "| docs/evidence/idp-2026-12-20.md |"));
    const q = verifiedProblems(withEvidence);
    expect(mentions(q, "VERIFIED uten artefakt i «Runtime-bevis»")).toBe(false);
    expect(mentions(q, "toppteksten sier at `VERIFIED` ikke finnes i tabellen")).toBe(true);
  });

  it("funnregisteret: et statusord som ikke er i ordforrådet, og CODE_FIXED uten kodebevis, felles", () => {
    expect(mentions(verifiedProblems(mapLine(env, "ledger", "| JARVIS-179 |", (l) => l.replace("| `DEFERRED` |", "| `DONE` |"))), "statusordet «DONE»")).toBe(true);
    const noCode = mapLine(env, "ledger", "| JARVIS-001 |", (l) => {
      const cells = l.split(" | ");
      cells[5] = "—";
      return cells.join(" | ");
    });
    expect(mentions(verifiedProblems(noCode), "JARVIS-001")).toBe(true);
    expect(mentions(verifiedProblems(noCode), "CODE_FIXED uten Kodebevis")).toBe(true);
  });

  it("en ledgerrad med feil antall celler felles", () => {
    expect(mentions(verifiedProblems(mapLine(env, "ledger", "| JARVIS-002 |", (l) => `${l} ekstra |`)), "JARVIS-002")).toBe(true);
  });
});
