import { describe, expect, it } from "vitest";
import { EVIDENCE_RE, loadEnv, mapAt, need, prepend, tableRows, withDoc } from "./fixtures/adopt1b-doc-lib.ts";
import { LEDGER_STATUSES, verifiedClaims, verifiedProblems } from "./fixtures/adopt1b-registers-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F14; ADR-001 §2.4): `VERIFIED` betyr runtime-bevis på gjeldende kode, lenket. Lukkingsmatrisen har en vakt for dette (wpj-closure-matrix); funnregisteret, OWNER_ACTIONS, PROJECT_STATUS,
 * PROGRAM_CONFLICTS, CLAUDE.md og de nyeste D-radene hadde ingen, så «Ingenting er VERIFIED» kunne bli «Alt er VERIFIED» uten at noe feller. Vakten feller en PÅSTAND om `VERIFIED` (en statuscelle, eller
 * «<noe> er/blir/var VERIFIED») som ikke er avkreftet («Ingenting er VERIFIED», «NOT VERIFIED», «ikke VERIFIED») og ikke har et artefakt i samme linje (docs/evidence/ eller en https-lenke).
 * Funnregisteret får i tillegg et lukket statusordforråd, artefakt i «Runtime-bevis» for en VERIFIED-rad og kodebevis for en CODE_FIXED-rad.
 * Selvtestene legger påstandene FØRST i en kopi av dokumentet, eller bytter en celle i en rad de finner ut fra strukturen (første rad med et gitt statusord), aldri ut fra en fast setning eller en fast JARVIS-id:
 * lead flytter statusene i funnregisteret i hver pakke, og en vanlig oppdatering skal ikke gjøre selvtestene røde.
 */
const env = loadEnv();
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

/** Linjen med celle nr. `index` (0-basert) byttet. Brukes bare på rader uten «\|» (cellene deles på «|»). */
const withCell = (line: string, index: number, value: string): string => {
  const parts = line.split("|");
  parts[index + 1] = ` ${value} `;
  return parts.join("|");
};
const statusWord = (cell: string | undefined): string => /^`?([A-Z_]+)`?/.exec(cell ?? "")?.[1] ?? "";

/** Funnregisterets rader med ti celler og uten «\|» (linjenummer, celler); selvtestene bytter celler i disse. */
const ledgerRows = tableRows(env.docs.ledger).filter((r) => /^JARVIS-\d+$/.test(r.cells[0] ?? "") && r.cells.length === 10 && !(env.docs.ledger.split("\n")[r.line - 1] ?? "").includes("\\|"));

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
  it("en ny påstand «Alt er VERIFIED» i PROJECT_STATUS felles", () => {
    const p = verifiedProblems(prepend(env, "status", "- **Alt er `VERIFIED`:** NAS-kjøring gjort."));
    expect(mentions(p, "PROJECT_STATUS l.1:")).toBe(true);
    expect(mentions(p, "påstår VERIFIED uten artefakt")).toBe(true);
  });

  it("ærlighetslinjen i PROJECT_STATUS helt fjernet felles (kanarifugl)", () => {
    const gone = withDoc(env, "status", env.docs.status.replace(/Ingenting er `VERIFIED`/g, "Alt gjenstår"));
    expect(gone.docs.status).not.toBe(env.docs.status);
    expect(mentions(verifiedProblems(gone), "har mistet ærlighetslinjen")).toBe(true);
  });

  it("en påstand med artefakt i samme linje er lov (docs/evidence/ eller https)", () => {
    const ok = prepend(env, "status", "- **Alt er `VERIFIED`** (docs/evidence/nas-2026-12-20.md): NAS-kjøring gjort.");
    expect(verifiedProblems(ok).filter((p) => p.startsWith("PROJECT_STATUS"))).toEqual([]);
    expect(mentions(verifiedProblems(prepend(env, "status", "- **Alt er `VERIFIED`:** NAS-kjøring gjort.")), "PROJECT_STATUS")).toBe(true);
  });

  it("OWNER_ACTIONS, PROGRAM_CONFLICTS, CLAUDE.md og de nyeste D-radene: en ny påstand «Alt er VERIFIED» felles", () => {
    for (const [key, label] of [["owner", "OWNER_ACTIONS"], ["conflicts", "PROGRAM_CONFLICTS"], ["claude", "CLAUDE.md"], ["matrix", "CLOSURE_MATRIX"]] as const) {
      expect(mentions(verifiedProblems(prepend(env, key, "Alt er `VERIFIED`.")), label), label).toBe(true);
    }
    // Den nyeste D-raden (fra D-496) uten en evidenslenke i linjen (en slik lenke ville gjort påstanden lovlig).
    const lines = env.docs.decisions.split("\n");
    const row = need(lines.map((l, i) => ({ l, i })).filter((x) => /^\| D-(\d+) \|/.test(x.l) && Number(/^\| D-(\d+) \|/.exec(x.l)![1]) >= 496 && !EVIDENCE_RE.test(x.l)).pop(), "en D-rad (D-496 eller nyere) uten evidenslenke");
    const claimed = mapAt(env, "decisions", row.i + 1, (l) => `${l} Alt er \`VERIFIED\`.`);
    expect(mentions(verifiedProblems(claimed), "DECISIONS (D-496 og nyere)")).toBe(true);
  });

  it("funnregisteret: en rad byttet til VERIFIED (uten artefakt) felles, og med artefakt må toppteksten endres", () => {
    const row = need(ledgerRows.find((r) => statusWord(r.cells[4]) !== "VERIFIED" && !EVIDENCE_RE.test(r.cells[7] ?? "")), "en funnregisterrad uten VERIFIED og uten runtime-bevis");
    const flipped = mapAt(env, "ledger", row.line, (l) => withCell(l, 4, "`VERIFIED`"));
    const p = verifiedProblems(flipped);
    expect(mentions(p, row.cells[0] ?? "")).toBe(true);
    expect(mentions(p, "VERIFIED uten artefakt i «Runtime-bevis»")).toBe(true);
    const withEvidence = mapAt(flipped, "ledger", row.line, (l) => withCell(l, 7, "docs/evidence/idp-2026-12-20.md"));
    // Toppteksten (de seks første linjene) sier at `VERIFIED` ikke finnes i tabellen; setningen legges først slik at selvtesten ikke avhenger av den virkelige ordlyden.
    const q = verifiedProblems(prepend(withEvidence, "ledger", "`VERIFIED` finnes ikke i denne tabellen."));
    expect(mentions(q, "VERIFIED uten artefakt i «Runtime-bevis»")).toBe(false);
    expect(mentions(q, "toppteksten sier at `VERIFIED` ikke finnes i tabellen")).toBe(true);
  });

  it("funnregisteret: et statusord som ikke er i ordforrådet, og CODE_FIXED uten kodebevis, felles", () => {
    const any = need(ledgerRows[0], "en funnregisterrad");
    expect(mentions(verifiedProblems(mapAt(env, "ledger", any.line, (l) => withCell(l, 4, "`DONE`"))), "statusordet «DONE»")).toBe(true);
    const fixed = need(ledgerRows.find((r) => statusWord(r.cells[4]) === "CODE_FIXED"), "en CODE_FIXED-rad");
    const noCode = mapAt(env, "ledger", fixed.line, (l) => withCell(l, 5, "—"));
    expect(mentions(verifiedProblems(noCode), fixed.cells[0] ?? "")).toBe(true);
    expect(mentions(verifiedProblems(noCode), "CODE_FIXED uten Kodebevis")).toBe(true);
  });

  it("en ledgerrad med feil antall celler felles", () => {
    const row = need(ledgerRows[0], "en funnregisterrad");
    expect(mentions(verifiedProblems(mapAt(env, "ledger", row.line, (l) => `${l} ekstra |`)), row.cells[0] ?? "")).toBe(true);
  });
});
