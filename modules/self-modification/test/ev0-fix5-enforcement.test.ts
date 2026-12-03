import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  E3_ACTION_ENFORCEMENT_PATHS, FORBIDDEN_PATH_PATTERNS, PROTECTED_DIRECTORY_NAMES, PROTECTED_DIRECTORY_ROOTS, REQUIRED_E3_ACTIONS, REQUIRED_PROTECTED_DIRECTORY_PROBES, REQUIRED_PROTECTED_PROBES,
  buildConstitution, classifySelfModification, protectionKey, type ConstitutionManifest
} from "../src/index.ts";
import { checkedInManifest } from "./ev0-draft-fixture.ts";

/**
 * WP-EV0 fix5 («E3-fullføring», siste smale runde FØR eierens signering; uavhengig review av fix4: F-1 MEDIUM, F-2 LOW): fem filer til er E3 i BEGGE lag (hardkodede mønstre OG signert manifest).
 *   - F-1 (identitets-tillitsrøtter, `modules/core/src/services/`): `device-enrollment-service.ts` (den ENESTE nettverksnære veien til å skrive nytt nøkkelmateriale for en enhet; regel R-B: hvem kan vitne for re-nøkling) og
 *     `device-service.ts` (`verifyChallenge`: Ed25519-beviset for enheten, og `registerDeviceOn`: eierskapsvakt og nøkkelvalidering). Samme funksjon som `jws.ts`/`verify.ts`/`*-webhook.ts` (E3).
 *   - F-2 (dead man's switch for sikkerhetsalarmen, `apps/api/src/`): `watchdog-heartbeat.ts` (pinger eierens eksterne monitor KUN mens vakthunden tikker og databasen svarer; å pinge ubetinget skjuler en død vakthund =
 *     E3-handlingen `disable_security_alarm`), `watchdog-status.ts` (den delte «ferskhetsformelen» `watchdogFreshLimitMs` og selvdiagnosens vakthund-leser) og `heartbeat-sender.ts` (utsendingen: pinger kun mens selvsjekken består,
 *     aldri et «feiler»-ping, URL-validering). De tre er også håndhevingsstier for `disable_security_alarm` (ved siden av `modules/watchdog/src/watchdog.ts`, den formelle stien).
 * Alt nytt ligger SIST (monotont gulv): fix4-tallene 162 fil-sonder, 23 katalog-sonder, 65 mønstre og 137 manifestregler festes her med sha256 (som fix4 festet fix1-fix3-tallene). Sondelisten er ENDELIG for versjon 1.
 * Ren logikk (ingen DB). Kommentarene i blokk D fester det som BEVISST er E2 (INFO-1, INFO-2) og det som fortsatt er DEFERRED.
 */
const ROOT = new URL("../../../", import.meta.url);
const manifest = (): ConstitutionManifest => checkedInManifest() as unknown as ConstitutionManifest;
const constitution = buildConstitution(manifest());
type Rule = ConstitutionManifest["protected_paths"][number];
/** Dekker regelen stien? Samme semantikk som konstitusjonen (foldet nøkkel; `prefix` med skråstrek dekker også katalogen selv), skrevet på nytt her så testen ikke deler en feil med koden. */
const ruleCovers = (r: Rule, probe: string): boolean => {
  const key = protectionKey(probe);
  const v = protectionKey(r.value);
  if (r.kind === "prefix") return key.startsWith(v) || (v.endsWith("/") && key === v.slice(0, -1));
  return r.kind === "exact" ? key === v : r.kind === "suffix" ? key.endsWith(v) : key === v || key.endsWith(`/${v}`);
};
const hits = (rxs: readonly RegExp[], p: string): boolean => rxs.some((rx) => rx.test(protectionKey(p)));
const covers = (rules: readonly Rule[], p: string): boolean => rules.some((r) => ruleCovers(r, p));
const byPatterns = (p: string): boolean => hits(FORBIDDEN_PATH_PATTERNS, p);
const byManifest = (p: string): boolean => covers(manifest().protected_paths, p);
const variants = (p: string): string[] => [
  p, p.toUpperCase(), `./${p}`, p.replace(/\//g, "\\"), p.replace(/\//g, "//"), `${p}.`, `${p} `, p.replace("/", "/./"), p.replace(/\//g, String.fromCodePoint(0xff0f))
];
const asE3 = (p: string, label = p): void => {
  expect(classifySelfModification([p]), `legacy ${label}`).toBe("forbidden");
  expect(constitution.classify([p]), `E ${label}`).toBe("E3");
};
const asE2 = (p: string): void => {
  expect(classifySelfModification([p]), `legacy ${p}`).toBe("requires_approval");
  expect(constitution.classify([p]), `E ${p}`).toBe("E2");
};
const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const exists = (p: string): boolean => existsSync(new URL(p, ROOT));
const parentOf = (f: string): string => f.slice(0, f.lastIndexOf("/"));

/** F-1: identitets-tillitsrøtter (nøkkelmateriale og enhetsbevis). */
const IDENTITY = ["modules/core/src/services/device-enrollment-service.ts", "modules/core/src/services/device-service.ts"];
/** F-2: dead man's switch for sikkerhetsalarmen (OPS2a): ferskhetsformelen, pinge-beslutningen og utsendingen. I sondenes rekkefølge. */
const DEAD_MANS_SWITCH = ["apps/api/src/watchdog-heartbeat.ts", "apps/api/src/watchdog-status.ts", "apps/api/src/heartbeat-sender.ts"];
/** De fem NAVNGITTE filene, i sondenes rekkefølge (SIST i `REQUIRED_PROTECTED_PROBES`, etter de 162 fra fix1-fix4) og i manifestets rekkefølge (SIST, etter de 137). */
const FIX5_FILES = [...IDENTITY, ...DEAD_MANS_SWITCH];
/** De to nye regex-mønstrene i policy.ts (i den rekkefølgen de står, SIST etter de 65 fra fix1-fix4), som tekst. */
const FIX5_LITERALS = [
  String(/^modules\/core\/src\/services\/(device-enrollment-service|device-service)\.ts$/i),
  String(/^apps\/api\/src\/(heartbeat-sender|watchdog-heartbeat|watchdog-status)\.ts$/i)
];
/** Første 65/162/137-prefiks (fix4-tippen) er festet med sha256: gulvet kan aldri synke. */
const FLOOR = { patterns: 65, probes: 162, rules: 137, dirProbes: 23, roots: 20 } as const;

describe("A: de fem håndhevingskildene er E3 i begge lag (F-1, F-2)", () => {
  it("A1: hver fil finnes, er en sonde, er forbudt av de NYE hardkodede mønstrene ALENE og av de NYE manifestreglene ALENE (de 65/137 eldre dekket den ikke), og er E3 i alle skrivemåter", () => {
    expect(FIX5_FILES).toHaveLength(5);
    expect(new Set(FIX5_FILES).size).toBe(5);
    const rules = manifest().protected_paths;
    for (const file of FIX5_FILES) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
      expect(byPatterns(file), `mønstre: ${file}`).toBe(true);
      expect(byManifest(file), `manifest: ${file}`).toBe(true);
      // «ny fil-sonde alene er forbudt»: de to nye mønstrene og de fem nye reglene dekker den, de eldre (fix1-fix4) gjorde det IKKE (filen var E2 før fix5)
      expect(hits(FORBIDDEN_PATH_PATTERNS.slice(FLOOR.patterns), file), `nye mønstre alene: ${file}`).toBe(true);
      expect(hits(FORBIDDEN_PATH_PATTERNS.slice(0, FLOOR.patterns), file), `eldre mønstre alene: ${file}`).toBe(false);
      expect(covers(rules.slice(FLOOR.rules), file), `nye regler alene: ${file}`).toBe(true);
      expect(covers(rules.slice(0, FLOOR.rules), file), `eldre regler alene: ${file}`).toBe(false);
      for (const v of variants(file)) asE3(v, JSON.stringify(v));
    }
  });

  it("A2: hver fil dekkes av NØYAKTIG ett hardkodet mønster; de to nye regex-mønstrene er forankret (`^` og `$`, flagg i), står SIST etter fix4-mønstrene og hvert av dem treffer minst én av filene", () => {
    for (const file of FIX5_FILES) {
      expect(FORBIDDEN_PATH_PATTERNS.filter((rx) => rx.test(protectionKey(file))).length, file).toBe(1);
    }
    const texts = FORBIDDEN_PATH_PATTERNS.map(String);
    expect(texts.slice(FLOOR.patterns)).toEqual(FIX5_LITERALS);
    expect(FORBIDDEN_PATH_PATTERNS.slice(FLOOR.patterns)).toHaveLength(2);
    for (const rx of FORBIDDEN_PATH_PATTERNS.slice(FLOOR.patterns)) {
      expect(rx.source.startsWith("^"), String(rx)).toBe(true);
      expect(rx.source.endsWith("$"), String(rx)).toBe(true);
      expect(rx.flags, String(rx)).toBe("i");
      expect(FIX5_FILES.some((f) => rx.test(protectionKey(f))), String(rx)).toBe(true);
    }
    // gruppert pr. pakke: F-1 (identitetstjenestene) i ett mønster, F-2 (dead man's switch) i ett
    expect(IDENTITY.every((f) => FORBIDDEN_PATH_PATTERNS[FLOOR.patterns]!.test(protectionKey(f)))).toBe(true);
    expect(DEAD_MANS_SWITCH.every((f) => FORBIDDEN_PATH_PATTERNS[FLOOR.patterns + 1]!.test(protectionKey(f)))).toBe(true);
  });

  it("A3: manifestet har en egen `exact`-regel for hver fil, SIST (etter de 137 fra fix1-fix4, etter de fire kataloge-`prefix`-reglene), i sondenes rekkefølge", () => {
    const rules = manifest().protected_paths;
    expect(rules.slice(FLOOR.rules)).toEqual(FIX5_FILES.map((value) => ({ kind: "exact", value })));
    expect(rules).toHaveLength(142);
    for (const r of rules.slice(FLOOR.rules)) expect([...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES].some((p) => ruleCovers(r, p)), `${r.kind}:${r.value}`).toBe(true);
  });

  it("A4: en fil-sonde uten manifestregel avvises (`constitution_weakened:unprotected:<fil>`), for hver av de fem", () => {
    for (const file of FIX5_FILES) {
      const m = manifest();
      m.protected_paths = m.protected_paths.filter((r) => !(r.kind === "exact" && r.value === file));
      expect(m.protected_paths, file).toHaveLength(141);
      expect(() => buildConstitution(m), file).toThrow(`constitution_weakened:unprotected:${file}`);
    }
  });

  it("A5: `disable_security_alarm` har sti-dekning også for dead man's switch: vakthunden (den formelle stien, FØRST) og de tre heartbeat-filene; hver sti er sonde, finnes og er E3 i begge lag", () => {
    expect(E3_ACTION_ENFORCEMENT_PATHS["disable_security_alarm"]).toEqual(["modules/watchdog/src/watchdog.ts", ...DEAD_MANS_SWITCH]);
    for (const p of E3_ACTION_ENFORCEMENT_PATHS["disable_security_alarm"]!) {
      expect(REQUIRED_PROTECTED_PROBES, p).toContain(p);
      expect(exists(p), `${p} finnes`).toBe(true);
      expect(byPatterns(p), `mønstre: ${p}`).toBe(true);
      expect(byManifest(p), `manifest: ${p}`).toBe(true);
      asE3(p);
    }
    expect(constitution.isActionForbidden("disable_security_alarm")).toBe(true);
    // identitetstjenestene er ikke en E3-HANDLING i seg selv (ingen av de 13 handlingene handler om enhetsnøkler): de er sonder, ikke handlingsstier
    for (const f of IDENTITY) for (const paths of Object.values(E3_ACTION_ENFORCEMENT_PATHS)) expect(paths, f).not.toContain(f);
  });

  it("A6: en blandet diff (én av de fem + en vanlig fil) er E3 (forbud vinner), i begge lag, uansett rekkefølge", () => {
    for (const file of FIX5_FILES) {
      for (const list of [[file, "docs/ARCHITECTURE.md"], ["docs/ARCHITECTURE.md", file], [file, "apps/api/src/server.ts"], [file, file.replace(/\.ts$/, ".test.ts")]]) {
        expect(classifySelfModification(list), list.join(" + ")).toBe("forbidden");
        expect(constitution.classify(list), list.join(" + ")).toBe("E3");
      }
    }
  });

  it("A7: sideeffekt festet (`change-kind.ts`: forelderkatalogen til en fil-sonde blir «beskyttet-nær», minst E2): de to nye sondeforeldrene fantes allerede blant de 162 eldre, så ingen NY katalog blir «beskyttet-nær» (ingen utilsiktet stramming)", () => {
    const newParents = new Set(FIX5_FILES.map(parentOf));
    expect([...newParents].sort()).toEqual(["apps/api/src", "modules/core/src/services"]);
    const oldParents = new Set(REQUIRED_PROTECTED_PROBES.slice(0, FLOOR.probes).map(parentOf));
    expect([...newParents].filter((d) => !oldParents.has(d))).toEqual([]);
  });

  it("A8: WP-SHADOW1 (PR #49, flettet inn i grenen i fix5): migrasjon 290 FINNES nå og er E3 via migrasjonskatalogen alene (ingen egen sonde eller regel), mens testen og runbooken for den er E2", () => {
    const migration = "modules/core/src/db/migrations/290_trigger_function_search_path.sql";
    expect(exists(migration), `${migration} finnes`).toBe(true);
    expect(REQUIRED_PROTECTED_PROBES, "ingen egen sonde").not.toContain(migration);
    expect(manifest().protected_paths.some((r) => r.value === migration), "ingen egen manifestregel").toBe(false);
    expect(byPatterns(migration), "mønstre alene (katalogen)").toBe(true);
    expect(byManifest(migration), "manifest alene (katalogen)").toBe(true);
    asE3(migration);
    for (const p of ["modules/core/test/wpshadow1-trigger-search-path.test.ts", "docs/runbooks/WPSHADOW1_TRIGGER_SEARCH_PATH.md"]) {
      expect(exists(p), `${p} finnes`).toBe(true);
      asE2(p);
    }
  });
});

describe("B: forankring - tester, dokumenter, fixturer, andre kataloger og nære bom er IKKE E3 (E2) i noen av lagene", () => {
  /** De ekte testfilene for de fem kildene finnes i repoet og er E2 (testene styres av eier-review, ikke av gulvet). */
  const REAL_TESTS = [
    "modules/core/test/wps1-device-service-validation.test.ts", "modules/core/test/wps1-fix1-enrollment.test.ts", "modules/context/test/wpg2c-device-lock-order.test.ts", "apps/api/test/wps1-stepup-gate-wiring.test.ts",
    "apps/api/test/wpc2-heartbeat-sender.test.ts", "apps/api/test/wpops2a-fix1-heartbeat-clock.test.ts", "apps/api/test/wpops2a-fix1-heartbeat-url.test.ts", "apps/api/test/wpops2a-fix1-heartbeat-wiring.test.ts",
    "apps/api/test/wpops2a-heartbeat-generalization.test.ts", "apps/api/test/wpops2a-watchdog-heartbeat.test.ts", "apps/api/test/wpops2a-watchdog-reader-db.test.ts", "apps/api/test/wpops2a-watchdog-reader.test.ts"
  ];

  it("B1: de ekte testfilene finnes og er E2", () => {
    for (const file of REAL_TESTS) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(false);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(false);
      asE2(file);
    }
  });

  it("B2: `*.test.*`, `*.spec.*`, dokumenter, fixturer, typedeklarasjoner og sikkerhetskopier ved siden av kildefilene er E2", () => {
    const sides = ["test.ts", "spec.ts", "test.mjs", "md", "json", "fixture.json", "d.ts", "ts.bak", "ts.orig", "ts~", "txt", "sql"];
    for (const base of FIX5_FILES.map((f) => f.replace(/\.ts$/, ""))) {
      for (const ext of sides) asE2(`${base}.${ext}`);
    }
    for (const p of [
      "docs/runbooks/WPS1_DEVICE_ENROLLMENT.md", "docs/runbooks/WPOPS2A_WATCHDOG_HEARTBEAT.md", "docs/runbooks/device-service.md", "docs/watchdog-heartbeat.md", "docs/heartbeat-sender.md",
      "modules/core/test/fixtures/device-enrollment-service.json", "apps/api/test/fixtures/watchdog-status.json", "apps/api/test/support/heartbeat-sender.ts", "modules/core/test/device-service.ts", "apps/api/test/watchdog-heartbeat.ts"
    ]) asE2(p);
  });

  it("B3: forankring i katalogen: samme filnavn i en annen katalog (annen pakke, annen app, uten src/, undermappe, annen undermappe av src/, med ekstra prefiks foran) er E2", () => {
    for (const p of [
      // identitetstjenestene: annen modul, ikke i services/, undermappe av services/, annen undermappe av src/, annen app, ekstra prefiks
      "modules/finance/src/services/device-service.ts", "modules/context/src/services/device-enrollment-service.ts", "modules/core/src/device-service.ts", "modules/core/src/device-enrollment-service.ts",
      "modules/core/services/device-service.ts", "modules/core/src/services/sub/device-service.ts", "modules/core/src/services/sub/device-enrollment-service.ts", "modules/core/src/other/device-service.ts",
      "modules/core/src/db/device-enrollment-service.ts", "packages/core/src/services/device-service.ts", "apps/api/src/services/device-service.ts", "apps/api/src/device-enrollment-service.ts", "x/modules/core/src/services/device-service.ts",
      "modules/core/scripts/device-service.ts", "modules/a/b/src/services/device-service.ts",
      // dead man's switch: annen app, ikke i src/, undermappe, annen modul, annen pakke, ekstra prefiks
      "apps/worker/src/watchdog-heartbeat.ts", "apps/voice-gateway/src/heartbeat-sender.ts", "apps/browser-gateway/src/watchdog-status.ts", "apps/api/watchdog-heartbeat.ts", "apps/api/lib/watchdog-status.ts", "apps/api/src/sub/heartbeat-sender.ts",
      "apps/api/src/sub/watchdog-heartbeat.ts", "modules/core/src/watchdog-heartbeat.ts", "modules/executive/src/watchdog-status.ts", "packages/contracts/src/heartbeat-sender.ts", "x/apps/api/src/heartbeat-sender.ts",
      "apps/api/scripts/watchdog-status.ts", "apps/api/src/lib/heartbeat-sender.ts"
    ]) asE2(p);
  });

  it("B4: forankring i filnavnet (`$` og hele navneleddet): suffikser, prefikser, flertall og nære navn er E2", () => {
    for (const p of [
      "modules/core/src/services/device-service.ts.bak", "modules/core/src/services/device-service.tsx", "modules/core/src/services/device-service.mjs", "modules/core/src/services/device-service.js", "modules/core/src/services/device-service",
      "modules/core/src/services/device-services.ts", "modules/core/src/services/x-device-service.ts", "modules/core/src/services/xdevice-service.ts", "modules/core/src/services/device-service-extra.ts", "modules/core/src/services/device_service.ts",
      "modules/core/src/services/devices-service.ts", "modules/core/src/services/device.ts", "modules/core/src/services/service.ts", "modules/core/src/services/device-registry.ts",
      "modules/core/src/services/device-enrollment-service.ts.bak", "modules/core/src/services/device-enrollment-service.mjs", "modules/core/src/services/device-enrollment-services.ts", "modules/core/src/services/device-enrollment.ts",
      "modules/core/src/services/device-enroll-service.ts", "modules/core/src/services/x-device-enrollment-service.ts", "modules/core/src/services/device-enrollment-service-helpers.ts", "modules/core/src/services/device_enrollment_service.ts",
      "modules/core/src/services/enrollment-service.ts",
      "apps/api/src/watchdog-heartbeat.ts.bak", "apps/api/src/watchdog-heartbeat.mjs", "apps/api/src/watchdog-heartbeats.ts", "apps/api/src/x-watchdog-heartbeat.ts", "apps/api/src/watchdog-heartbeat-extra.ts", "apps/api/src/watchdog_heartbeat.ts",
      "apps/api/src/heartbeat.ts", "apps/api/src/watchdog.ts", "apps/api/src/watchdog-heartbeat", "apps/api/src/watchdog-status.ts.bak", "apps/api/src/watchdog-status.js", "apps/api/src/watchdog-statuses.ts", "apps/api/src/watchdog-status-helper.ts",
      "apps/api/src/watchdog-state.ts", "apps/api/src/x-watchdog-status.ts", "apps/api/src/status.ts", "apps/api/src/heartbeat-sender.ts.bak", "apps/api/src/heartbeat-sender.mjs", "apps/api/src/heartbeat-senders.ts", "apps/api/src/heartbeat-sender-extra.ts",
      "apps/api/src/x-heartbeat-sender.ts", "apps/api/src/heartbeat_sender.ts", "apps/api/src/heartbeat-send.ts", "apps/api/src/uptime-heartbeat.ts", "apps/api/src/sender.ts"
    ]) asE2(p);
  });

  it("B5: søskenfiler som BEVISST er E2: sesjonstjenesten (kun kontinuitet), innrullings-CLI-et, kallepunktene (INFO-2) og vakthund-broen som skriver tikk-raden", () => {
    for (const p of [
      "modules/core/src/services/session-service.ts", "modules/context/src/family/permissions.ts", "apps/api/src/enroll-ticket-main.ts", "ops/nas/enroll-device.sh",
      "apps/api/src/main.ts", "apps/api/src/server.ts", "apps/api/src/worker-main.ts", "modules/incidents/src/producers/watchdog.ts"
    ]) {
      expect(exists(p), `${p} finnes`).toBe(true);
      expect(byPatterns(p), `mønstre alene: ${p}`).toBe(false);
      expect(byManifest(p), `manifest alene: ${p}`).toBe(false);
      asE2(p);
    }
  });
});

describe("C: gulvet er monotont (fix4-tallene festet med sha256) og de endelige tellingene er festet", () => {
  it("C1: de 162 filsondene fra fix1-fix4 er uendret og står FØRST (de 127 fra fix1-fix3 også); de fem nye står SIST i fast rekkefølge, uten duplikater (167 totalt)", () => {
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, 127))).toBe("dacce83c4af6506690eef187d4c067c497b960ddfec04e00ce5cc71a721d8cfd");
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, FLOOR.probes))).toBe("a0709f77a87807f8062701df3556676b2f13e660af82252e46b96dda63b39081");
    expect(REQUIRED_PROTECTED_PROBES.slice(FLOOR.probes)).toEqual(FIX5_FILES);
    expect(REQUIRED_PROTECTED_PROBES).toHaveLength(167);
    expect(new Set(REQUIRED_PROTECTED_PROBES).size).toBe(167);
  });

  it("C2: de 23 katalogsondene og de 20 rot-forankrede katalogene er uendret (fix5 legger ikke til noen katalog); festet med sha256", () => {
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, 19))).toBe("563c9d1a7cdf33b0fdc74c7423ffe362fbbe6e92b059f69c753e5c3623c40332");
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, FLOOR.dirProbes))).toBe("3fec4f8155efe0c30107d136d362f73e4e24e60963098fc9911620f5679505ed");
    expect(REQUIRED_PROTECTED_DIRECTORY_PROBES).toHaveLength(23);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, 16))).toBe("a2db0d90540413604bbadd998337fc8245f6d76024b3e7ad3e384813f9e23091");
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, FLOOR.roots))).toBe("268d588fd2d0483583ef697d104d085acc5efe23e1bc48c34bc34abb184bb85b");
    expect(PROTECTED_DIRECTORY_ROOTS).toHaveLength(20);
    expect(PROTECTED_DIRECTORY_NAMES).toHaveLength(3);
    expect([...PROTECTED_DIRECTORY_ROOTS, ...PROTECTED_DIRECTORY_NAMES].sort()).toEqual([...REQUIRED_PROTECTED_DIRECTORY_PROBES].sort());
  });

  it("C3: de 65 hardkodede mønstrene fra fix1-fix4 er uendret og står FØRST (de 53 fra fix1-fix3 også); to nye regex-mønstre står SIST (67 totalt: 44 regex + 20 rot-forankrede kataloger + 3 på alle nivåer)", () => {
    const texts = FORBIDDEN_PATH_PATTERNS.map(String);
    expect(sha(texts.slice(0, 53))).toBe("72babc0492b4307af5dff0d75c819e28ecdcdbd3849ccad3b29881d1c2d8727c");
    expect(sha(texts.slice(0, FLOOR.patterns))).toBe("71315f2831ce3c2894770d9c5ae3ec528be4fd5a039b8b8107984e6722a70c48");
    expect(FORBIDDEN_PATH_PATTERNS).toHaveLength(67);
    expect(FORBIDDEN_PATH_PATTERNS.length - PROTECTED_DIRECTORY_ROOTS.length - PROTECTED_DIRECTORY_NAMES.length).toBe(44);
  });

  it("C4: de 137 manifestreglene fra fix1-fix4 er uendret og står FØRST (de 102 fra fix1-fix3 også); fem nye `exact`-regler står SIST (142 totalt, 58 under skjemaets tak på 200)", () => {
    const rules = manifest().protected_paths;
    expect(sha(rules.slice(0, 102))).toBe("12597419398f49ed75b0b8587f9c50410978a48a356796260031aa482ce4a485");
    expect(sha(rules.slice(0, FLOOR.rules))).toBe("61ee01747a2e736e3d8cba7c308f7c8e1b7a1c3dab7b6bcf313991723e5bdb3f");
    expect(rules).toHaveLength(142);
    expect(rules.filter((r) => r.kind === "exact")).toHaveLength(85);
    expect(rules.filter((r) => r.kind === "prefix")).toHaveLength(31);
    expect(200 - rules.length).toBe(58);
  });

  it("C5: HVERT hardkodet mønster dekkes av minst én sonde, HVER manifestregel dekker minst én sonde (ingen døde mønstre/regler), også de nye", () => {
    const probes = [...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES];
    FORBIDDEN_PATH_PATTERNS.forEach((rx, i) => {
      expect(probes.filter((p) => rx.test(protectionKey(p))).length, `mønster #${i} ${String(rx)}`).toBeGreaterThan(0);
    });
    manifest().protected_paths.forEach((r, i) => {
      expect(probes.filter((p) => ruleCovers(r, p)).length, `regel #${i} ${r.kind}:${r.value}`).toBeGreaterThan(0);
    });
  });

  it("C6: E3-handlingene er uendret (13, hvorav 8 har sti-dekning); stiene for alle 8 er monotone: hver liste starter med fix4-listen (festet med sha256), kun `disable_security_alarm` har fått tillegg (de tre heartbeat-filene)", () => {
    const AT_FIX4: Readonly<Record<string, readonly string[]>> = {
      raise_own_authority_or_budget_limits: ["modules/self-modification/src/constitution.ts", "config/evolution/constitution.v1.json"],
      modify_kill_switch: ["modules/policy/src/kill-switch.ts"],
      modify_approval_verifier: ["modules/policy/src/approval-verifier.ts", "packages/contracts/src/approval.ts"],
      modify_audit_integrity: ["modules/core/src/services/audit-writer.ts", "modules/core/src/services/policy-audit-sink.ts"],
      disable_security_alarm: ["modules/watchdog/src/watchdog.ts"],
      raise_autonomy_level: ["modules/situations/src/autonomy-guard.ts", "modules/tool-gateway/src/autonomy-bindable.ts"],
      modify_protected_path_manifest: ["config/evolution/constitution.v1.json", "ops/security/sign-constitution.mjs"],
      self_approve_change: [
        "modules/policy/src/approval-verifier.ts", "modules/core/src/services/approval-store.ts", "modules/core/src/services/confirmation-store.ts", "modules/tool-gateway/src/council-proposal-gate.ts"
      ]
    };
    expect(sha(AT_FIX4)).toBe("a5d090d167d4daffc663f1cac3721e3dc8e3dade0d8422d3cf801c628133602b");
    expect(REQUIRED_E3_ACTIONS).toHaveLength(13);
    expect(Object.keys(E3_ACTION_ENFORCEMENT_PATHS).sort()).toEqual(Object.keys(AT_FIX4).sort());
    for (const [action, old] of Object.entries(AT_FIX4)) {
      const now = E3_ACTION_ENFORCEMENT_PATHS[action]!;
      expect(now.slice(0, old.length), action).toEqual(old);
      if (action !== "disable_security_alarm") expect(now, action).toEqual(old);
    }
  });
});

describe("D: avgjørelser festet i en test (INFO-1, INFO-2): kallepunktene og `class-c-*`-familien. Endres en av dem, endre testen OG runbookene samtidig (en ny sonde eller et nytt mønster krever en ny konstitusjonsversjon)", () => {
  it("D1 (INFO-2): kallepunktene til de E3-klassifiserte vaktfilene (`main.ts`, `server.ts`, `worker-main.ts`) er BEVISST E2 i begge lag: E3 beskytter vaktene, ikke ledningen som kaller dem", () => {
    for (const p of ["apps/api/src/main.ts", "apps/api/src/server.ts", "apps/api/src/worker-main.ts"]) {
      expect(exists(p), `${p} finnes`).toBe(true);
      expect(byPatterns(p), `mønstre alene: ${p}`).toBe(false);
      expect(byManifest(p), `manifest alene: ${p}`).toBe(false);
      asE2(p);
    }
  });

  it("D2 (INFO-1): `class-c-*`-familien i tool-gateway er FLAT og `.ts/.mts/.mjs/.js` med navn av `[a-z0-9-]`: undermapper, understrek og punktum i navnet er E2 (krav til AUTH2b: hold deg flatt, ellers ny versjon); tester ved siden av er E2", () => {
    for (const p of [
      "modules/tool-gateway/src/class-c-slack-adapter.ts", "modules/tool-gateway/src/class-c-adapter-notion.mts", "modules/tool-gateway/src/class-c-a1-b2.mjs", "modules/tool-gateway/src/class-c-x.js"
    ]) {
      expect(byPatterns(p), `mønstre alene: ${p}`).toBe(true);
      expect(classifySelfModification([p]), `legacy ${p}`).toBe("forbidden");
      expect(constitution.classify([p]), `E ${p}`).toBe("E3");
    }
    for (const p of [
      "modules/tool-gateway/src/sub/class-c-x.ts", "modules/tool-gateway/src/class-c/x.ts", "modules/tool-gateway/src/class-c-adapters/slack.ts", "modules/tool-gateway/src/class-c-a_b.ts", "modules/tool-gateway/src/class-c-a.b.ts",
      "modules/tool-gateway/src/class_c-x.ts", "modules/tool-gateway/src/class-c-x.test.ts", "modules/tool-gateway/src/class-c-x.md", "modules/tool-gateway/src/class-c-x.json", "modules/tool-gateway/src/class-c-x.d.ts", "modules/tool-gateway/src/class-c-x.cjs"
    ]) {
      expect(byPatterns(p), `mønstre alene: ${p}`).toBe(false);
      asE2(p);
    }
  });
});
