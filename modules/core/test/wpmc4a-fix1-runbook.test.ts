import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { preflightStep } from "./support/wpmc4a-runbook-sql.ts";

/**
 * WP-MC4a fiks-runde 1, 2 og 3: dokumentvakt for tallene i runbook §11 (fiks-rundenes egne mutanter) og for at hver `wpmc4a-fix<N>-*`-test runbooken peker på finnes (og at hver slik test på disk er nevnt). Tallene råtner ellers: gruppene skal summere til totalen,
 * og «drept + ekvivalent» skal være totalen. Byggerens egen mutanttabell (126) vaktes av `wpmc4a-runbook`; denne vakten rører den ikke. Fiks-runde 2 har sin egen blokk med samme form.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC4A_DEVICE_TRUST.md"), "utf8");
const TEST_ROOTS = ["modules/core/test", "modules/owner-controls/test", "apps/api/test", "packages/contracts/test"];

function section11(): string {
  const start = doc.search(/^## 11\. /m);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 3);
  const next = rest.search(/^## \d+\. /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Blokken til fiks-runde `round`: fra overskriften `**Fiks-runde N:` til neste fiks-runde-overskrift (eller slutten av §11). */
function roundBlock(text: string, round: number): string {
  const start = text.indexOf(`**Fiks-runde ${round}:`);
  expect(start, `§11 har en blokk for fiks-runde ${round}`).toBeGreaterThanOrEqual(0);
  const after = text.slice(start + 3);
  const next = after.search(/\*\*Fiks-runde \d+:/);
  return next < 0 ? text.slice(start) : text.slice(start, start + 3 + next);
}

for (const round of [1, 2, 3]) {
  describe(`runbook §11: fiks-runde ${round}-mutantene`, () => {
    const block = roundBlock(section11(), round);
    const total = Number(new RegExp(`\\*\\*Fiks-runde ${round}: (\\d+) egne mutanter`).exec(block)?.[1]);

    it("gruppene (punktlisten) summerer til det oppgitte totale antallet", () => {
      expect(total).toBeGreaterThanOrEqual(round === 1 ? 40 : round === 2 ? 10 : 20);
      const groups = block.split("\n").filter((l) => l.startsWith("- ")).map((l) => Number(/: (\d+)$/.exec(l.trim())?.[1]));
      expect(groups.length).toBeGreaterThanOrEqual(4);
      for (const n of groups) expect(Number.isInteger(n) && n > 0).toBe(true);
      expect(groups.reduce((a, b) => a + b, 0)).toBe(total);
    });

    it("utfallet er konsistent: første kjøring (drept + overlevende) og sluttstatus (drept + ekvivalent) er begge totalen, og hver overlevende er et forklart testhull eller ekvivalent", () => {
      const first = /\*\*(\d+) ble drept i første kjøring og (\d+) overlevde\.\*\*/.exec(block);
      expect(Number(first?.[1]) + Number(first?.[2])).toBe(total);
      const final = new RegExp(`\\*\\*Sluttstatus for fiks-runde ${round}: (\\d+) drept, (\\d+) ekvivalent, 0 overlevende uforklart\\.\\*\\*`).exec(block);
      expect(Number(final?.[1]) + Number(final?.[2])).toBe(total);
      const equivalent = Number(final?.[2]);
      expect(Number(first?.[2]) - equivalent).toBeGreaterThanOrEqual(0);
      if (equivalent > 0) expect(block).toMatch(/EKVIVALENT/);
      if (Number(first?.[2]) - equivalent > 0) expect(block).toMatch(/TESTHULL/);
    });
  });
}

/** Teksten i seksjon `n` (fra overskriften til neste `## `). */
function sectionN(n: number): string {
  const start = doc.search(new RegExp(`^## ${n}\\. `, "m"));
  expect(start, `seksjon ${n} finnes`).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 3);
  const next = rest.search(/^## \d+\. /m);
  return next < 0 ? rest : rest.slice(0, next);
}
/** Teksten før første nummererte seksjon (statuslinjene og fiks-rundenes sammendrag). */
const front = doc.slice(0, doc.search(/^## 1\. /m));
/** Alle forekomster av `needle` i `text` er direkte etterfulgt av `after` (en setning som snus tilbake feller testen). */
function everyOccurrenceFollowedBy(text: string, needle: RegExp, after: string): void {
  const hits = [...text.matchAll(needle)];
  expect(hits.length, `${String(needle)} finnes`).toBeGreaterThan(0);
  for (const m of hits) {
    const at = m.index ?? 0;
    expect(text.slice(at, at + (m[0] as string).length + after.length), String(needle)).toBe(`${m[0]}${after}`);
  }
}

describe("runbook: ærlighetssetningene er LÅST (N2-I2, fiks-runde 3): en setning som fjernes eller snus tilbake feller testen", () => {
  it("§2 (N-L2): historikken er IKKE uforfalskelig for runtime; den er et sporingsspor, ikke et bevis", () => {
    const text = sectionN(2);
    for (const phrase of ["**Historikken er likevel ikke uforfalskelig for runtime (fiks-runde 2, N-L2):**", "kan skrive slike rader for `owner` og `signal`", "SPORINGSSPOR, ikke et bevis, mot en kompromittert runtime", "Låst av `wpmc4a-fix2-honest-limits`"]) expect(text, phrase).toContain(phrase);
    expect(text).not.toMatch(/Historikken er (likevel )?uforfalskelig/);
  });

  it("§3 (N-L1): «aldri klasse D» gjelder IKKE alt som autoriserer på en enhet (approverFor er PARTIAL til MC-7), og en mistenkt enhet skal tilbakekalles", () => {
    const text = sectionN(3);
    for (const phrase of ["**ÆRLIG (fiks-runde 2, N-L1): «aldri klasse D» gjelder IKKE alt som autoriserer på en enhet.**", "`approverFor` leser den IKKE før MC-7", "kan til da fortsatt SIGNERE klasse D-godkjenninger", "skal derfor TILBAKEKALLES"]) expect(text, phrase).toContain(phrase);
    // hver omtale av «aldri klasse D» i §3 er den ærlige benektelsen
    everyOccurrenceFollowedBy(text, /«aldri klasse D/g, "» gjelder IKKE alt");
  });

  it("§8 (N-I1): to låseomganger kan teoretisk gi en vranglås (40P01): ikke «aldri vranglås»", () => {
    const text = sectionN(8);
    for (const phrase of ["**Ikke «aldri vranglås» (fiks-runde 2, N-I1):**", "`40P01`", "ikke konstruert eller bevist"]) expect(text, phrase).toContain(phrase);
    for (const m of text.matchAll(/«aldri vranglås»/gi)) expect(text.slice(Math.max(0, (m.index ?? 0) - 5), m.index), "hver omtale av «aldri vranglås» er benektelsen").toBe("Ikke ");
  });

  it("§12 (N-L3, N-H1, N-I2): `restated` vokser uavgrenset og er DEFERRED; eldre enheter i btree-vinduet og flateregisteret er PARTIAL", () => {
    const text = sectionN(12);
    const bullets = text.split("\n").filter((l) => l.startsWith("- "));
    expect(bullets.some((l) => l.startsWith("- **DEFERRED (fiks-runde 2, N-L3): `restated` vokser uavgrenset.**")), "N-L3 er DEFERRED").toBe(true);
    expect(bullets.some((l) => l.startsWith("- **PARTIAL (fiks-runde 2, N-H1): eldre enheter i det smale btree-vinduet.**")), "N-H1 er PARTIAL").toBe(true);
    expect(bullets.some((l) => l.startsWith("- **PARTIAL (fiks-runde 2, N-I2): flateregisteret er en tripwire, ikke et bevis.**")), "N-I2 er PARTIAL").toBe(true);
    for (const phrase of ["**Foreslått design FØR produsentene kobles på:**", "Inntil dedupen er på plass må en signalprodusent selv avgrense frekvensen."]) expect(text, phrase).toContain(phrase);
  });
});

describe("runbook: fiks-runde 3-setningene er låst (N2-L1, N2-L2, N2-L3, N2-L4, N2-I4 til N2-I7)", () => {
  it("N2-L2 og N2-L1 (§7 steg 1): pre-flight og terskler er i BYTE, og oppskriften FØR 163 er ærlig om at nødveien i §8 ikke virker der; bare å fjerne raden hjelper", () => {
    const step = preflightStep(doc);
    for (const phrase of ["octet_length(device_id) > 1536", "Radgrensen for en indeksrad (ca. 2704) er i BYTE, ikke i tegn", "ca. 2640 byte", "Nødveien i §8 virker IKKE her", "En vanlig tilbakekalling hjelper heller ikke", "Det som hjelper er å FJERNE raden", "`session_grants` er den eneste tabellen med fremmednøkkel mot `devices` før 163", "**Etter at 163 er anvendt** gjelder nødveien i §8 i stedet"]) expect(step, phrase).toContain(phrase);
    // de gamle terskelene i TEGN er borte overalt (§7, §8, §9, §12)
    for (const stale of [/AS lengde FROM devices WHERE char_length\(device_id\) > 512 ORDER BY lengde/, /ca\. 2600 tegn/, /ca\. 2640 tegn/, /Tilbakekall eller fjern enheten først \(nødvei i §8\)/]) expect(doc, String(stale)).not.toMatch(stale);
    for (const n of [8, 9, 12]) expect(sectionN(n), `§${n} sier byte`).toContain("ca. 2640 byte");
    expect(sectionN(8), "§8: nødveien gjelder kun etter 163").toContain("**Denne nødveien gjelder KUN når 163 allerede er anvendt**");
  });

  it("N2-L4 (linje 3, K8, §6, §9): id-taket gjelder UAVHENGIG av flagget, og flagget AV ruller ikke tilbake taket", () => {
    expect(front).toContain("**To unntak gjelder uavhengig av flagget**");
    expect(front).toContain("**Flagget AV ruller IKKE tilbake taket.**");
    expect(front).not.toContain("**Databasen er et unntak** (se §9)");
    expect(sectionN(1)).toContain("**taket på en NY enhets-id (512 tegn) gjelder uavhengig av flagget**");
    expect(sectionN(6)).toContain("**Taket på en NY enhets-id gjelder også med AV (fiks-runde 3, N2-L4):**");
    const rollback = sectionN(9);
    for (const phrase of ["**Flagget AV ruller IKKE tilbake id-taket (fiks-runde 3, N2-L4):**", "IKKE id-taket (fiks-runde 1, A-L2; fiks-runde 3, N2-L4)", "`/devices/register` gir 400 `malformed_request` også med flagget AV"]) expect(rollback, phrase).toContain(phrase);
    expect(rollback).not.toContain("**«Flagg AV = main» gjelder koden og responsene, IKKE databasen (fiks-runde 1, A-L2):**");
  });

  it("N2-L3 (§7 steg 6, §8): `limited` håndheves først med enforce (observe logger kun), og NAS-CLI-en har KUN revoke-all, ingen enkelt-enhet-revoke", () => {
    const rollout = sectionN(7);
    expect(rollout).toContain("**NAS-CLI-en har kun `revoke-all` (fiks-runde 3, N2-L3):**");
    expect(rollout).toContain("`limited` håndheves først med `enforce`: under `observe` logges det kun");
    const revokeAll = sectionN(8);
    expect(revokeAll).toContain("**NAS-CLI-en har KUN `revoke-all` som tilbakekalling (fiks-runde 3, N2-L3):**");
    expect(revokeAll).toContain("aldri én enkelt enhet");
    expect(revokeAll).toContain("først håndheves med `enforce` (under `observe` logges det kun)");
  });

  it("N2-I4, N2-I5, N2-I6 og N2-I7 (§12): de ærlige begrensningene står der, og 163-kommentarene på linje 115 og 181 er ført som utdaterte (163 røres ikke)", () => {
    const text = sectionN(12);
    for (const phrase of ["**DOKUMENTERT (fiks-runde 3, N2-I4): terminal-escapingen har to kosmetiske grenser, og to oppslag er ikke pakket.**", "Cf-tegn UTEN terminalstyring", "en bokstavelig tekst `\\u{1b}`", "**DOKUMENTERT (fiks-runde 3, N2-I5): `/devices/challenge` har et snevrere id-mønster enn taket.**", "**DOKUMENTERT (fiks-runde 3, N2-I6): en ELDRE enhet med id over 512 tegn kan ikke rotere nøkkel eller vitne for en annen enhet.**", "**Utdaterte kommentarer i migrasjonen", "linje 115 i `163_device_trust.sql`", "linje 181: «Da kan en kompromittert runtime ikke forfalske historikk», N2-I7", "Les §2 i stedet for kommentaren"]) expect(text, phrase).toContain(phrase);
  });
});

describe("runbook: testene", () => {
  it("hver `wpmc4a-fix<N>-*`-test runbooken nevner finnes, og hver slik testfil på disk er nevnt i runbooken", () => {
    const named = new Set([...doc.matchAll(/`(wpmc4a-fix\d+-[a-z0-9-]+)`/g)].map((m) => m[1] as string));
    expect(named.size).toBeGreaterThanOrEqual(21);
    for (const name of named) expect(TEST_ROOTS.some((r) => existsSync(join(ROOT, r, `${name}.test.ts`))), `${name} finnes`).toBe(true);
    const onDisk = new Set<string>();
    for (const r of TEST_ROOTS) {
      for (const f of readdirSync(join(ROOT, r))) {
        const m = /^(wpmc4a-fix\d+-[a-z0-9-]+)\.test\.ts$/.exec(f);
        if (m !== null) onDisk.add(m[1] as string);
      }
    }
    expect(onDisk.size).toBeGreaterThanOrEqual(21);
    for (const name of onDisk) expect(named.has(name), `${name} er nevnt i runbooken`).toBe(true);
  });
});
