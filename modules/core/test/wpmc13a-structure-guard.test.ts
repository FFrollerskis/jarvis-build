import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PLANE_DIR, ROOT, allSourceFiles, callGraph, exportedFunctionNames, exportedValueNames, importRecords, importsBySpecifier, normalizeSql, parseSnippet, parseTs, recorderConstructionSites, recorderReferenceSites, sqlWrites, stringExprs, tokensOf, tsFilesIn,
  type SqlWrite
} from "./support/mc13a-ast.ts";

/**
 * WP-MC13a K3 + fix-runde 1 (review B MEDIUM-2): STRUKTURVAKT, bygget på EKTE AST (TypeScript-kompilatoren), ikke regex over tekst. Regelmotoren og lagrings-/varselkoden skal aldri kunne nå en modell, en LLM eller en embedding, og det skal ikke finnes
 * noen vei til å slette, omskrive eller undertrykke en hendelse eller et varsel utenom de vaktede skrivefunksjonene. Vakten er en snubletråd for review, ikke et sandkassebevis (den virkelige grensen er databasens triggere, grants og RLS): den FELLER ved et nytt
 * import, en ny skriving eller et forbudt uttrykk, slik at en endring må gjøres bevisst (flytt raden i listene under og forklar den). Den dekker omgåelsene review B fant: dynamisk `import()` (med malstreng og variabel), alias av `eval`/`globalThis`/`fetch`,
 * `performance`/`globalThis["Date"]` som klokke, skjemakvalifisert SQL (`UPDATE public.security_alerts`), og et nytt NAVNGITT import fra en tillatt pakke (spesifikatoren er den samme).
 * Fiks-runde 2 (delta-review NF-4, NF-10) lukker de billige av de nye omgåelsene: identiteten til ALLE verdier i barrelen og `@jarvis/core` (to nivåer dypt) sammenlignes med de rå skriverne ved kjøring (GN18: et objekt som bærer skriverne under et annet navn),
 * `Date`/`Math` som VERDI (alias: GN02/GN03), tekst bygget av biter (`.join`, `.concat`, `String.fromCharCode`, `atob`, `Buffer`, et beregnet oppslagsnøkkel: GN01), `process.<noe annet enn hrtime>` (GN04), SQL satt sammen av en liste (`[..].join("")`: GN05, GN10),
 * og en kallsted-vakt for `new SecurityEventRecorder(...)`/`triageAuthority` (NF-10). Tellerne for hva som slipper unna står under «KJENTE GRENSER».
 * Fiks-runde 3 (delta-review 2, NF-13) skjerper vakten uten å endre dens karakter: EKSPORTLISTEN per fil er pinnet (en ny eksportert verdi i `recorder.ts` flyter gjennom `export *` til barrelen, og en bundet kopi, en innpakning, et dypt objekt eller en getter med en skriver felles uansett form: GR01 til GR05),
 * ALLE referanser til recorder-klassen og fabrikken utenfor `recorder.ts` og oppstartskoblingen er forbudt, og oppstarten har nøyaktig to (importen og én `new`): GR12, GR13, GR16, GR17; og billige tilleggsregler for `new Date(...spredning)`, `extends Date`, `Intl`, `for await`/`await using`, `createRequire`/`node:module` og `.replace`/`.replaceAll`
 * (GR06 til GR09, GR11, GR19). Omfangspåstandene er rettet til det som faktisk skannes (se «KJENTE GRENSER»).
 *  1. importgrafen: NAVNGITTE importer per fil er pinnet, ingen dynamisk import/require, transitiv graf og forbudsmønster;
 *  2. forbudte uttrykk per fil (en policytabell: rene filer, lagring, orkestrering, kanal, rate-limit), og kontroll av at finneren selv fanger omgåelsene;
 *  3. skrivevakten: nøyaktig de pinnede SQL-skrivingene (funksjon, verb, kolonner og forutsetninger), ingen annen verb eller DDL, ingen skriving utenfor mappen;
 *  4. kallsted-vakten: kun `recorder.ts` kaller skrivefunksjonene; barrelen eksporterer ingen av dem (også ikke ved kjøring, med identitetskontroll);
 *  5. ingen nettverk, filsystem eller prosess i kjernen (kanalen er en port);
 *  6. kallsted-vakten for recorderen: kun oppstartskoblingen lager en `SecurityEventRecorder`, og den gir ingen autoritet (standard nekter alt);
 *  7. eksportlisten per fil er pinnet (NF-13).
 *
 * KJENTE GRENSER (ærlig: dette er en SNUBLETRÅD som feller en utilsiktet eller slurvete endring og tvinger en bevisst og synlig endring, IKKE en sikkerhetsgrense og ikke et sandkassebevis; grensen er databasens triggere, grants og RLS i migrasjon 164):
 *  - OMFANG (NF-13): «alle kildefiler» betyr filene under `<pakke>/src` i `apps`, `modules`, `packages` og `ops` (`allSourceFiles`), IKKE tester og IKKE filer utenfor `src` som `ops/security/*.mjs`: SQL i en slik fil skannes verken av denne vakten eller av K7e (GR15);
 *  - tekst kan fortsatt bygges på måter vakten ikke leser (`.split`, `.slice`, `.reverse`, tegnkoder, en variabel som bærer en sammensatt nøkkel som senere brukes som oppslag, refleksjon via andre objekter);
 *  - SQL satt sammen på andre måter enn `+`, malstreng og `.join` av en tekstliste (f.eks. to variabler som bærer hver sin bit: GR14) leses ikke utenfor mappen; innenfor mappen er byggeverktøyene selv forbudt (`.join()`, `.concat()`, `.replace()`, `String.fromCharCode` ...);
 *  - en dynamisk `import()`/`require()` med en beregnet sti er forbudt i alle kildefiler under `<pakke>/src` (i dag finnes ingen), ingen av dem importerer `node:module`, og en dypsti via pakkenavnet løser seg ikke (`exports` i `modules/core/package.json` har kun `.` og `./testing`; egen test);
 *  - K7e (`wpsec2-sink-guard`) leser heller ikke SQL satt sammen med `.join` eller av to variabler; den er en annen pakkes vakt;
 *  - identitetskontrollen ved kjøring ser ikke dypere enn to nivåer under en eksport og ikke en getter som kaster; eksportlisten (pinnen) er det som fanger en NY eksport uansett form;
 *  - et navn bygget av tekst (`"Security" + "EventRecorder"`) utenfor kjernen leses ikke av referansevakten.
 */
const CONTRACT = join(ROOT, "packages/contracts/src/security-event.ts");
const BARREL = "index.ts";
const sourceFiles = (): string[] => tsFilesIn(PLANE_DIR);

/** PINNET: nøyaktig NAVNGITTE importer per fil (`type X` er et typeimport). Et nytt import, også et nytt navn fra en tillatt pakke, feller testen og må føres hit bevisst. */
const PINNED_IMPORTS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "alert-sink.ts": {
    "@jarvis/contracts": ["type MinimumResponseIntent", "type SecurityEventScope", "type SecurityRisk", "type SecurityRuleId"]
  },
  "alerts.ts": {
    "./rules.ts": ["type SecurityAlertCandidate"],
    "./store.ts": ["SecurityEventRejectedError", "SecurityEventStoreError", "assertNoSecrets", "assertNoSecretsInComposedKey"],
    "@jarvis/contracts": [
      "MINIMUM_RESPONSE_INTENTS", "SecurityActorSchema", "SecurityAlertReasonCodeSchema", "SecurityAlertSchema", "maxSecurityRisk", "type MinimumResponseIntent", "type SecurityActor", "type SecurityAlert", "type SecurityAlertReasonCode",
      "type SecurityAlertState", "type SecurityEventScope", "type SecurityRisk", "type SecurityRuleId"
    ],
    "pg": ["type default as pg"]
  },
  "channel.ts": {
    "./alert-sink.ts": ["type AlertDeliveryOptions", "type AlertDeliveryResult", "type AlertSink", "type SecurityAlertNotification"],
    "./rate-limit.ts": ["monotonicNowMs"],
    "@jarvis/contracts": ["SECURITY_CORRELATION_PATTERN", "SECURITY_RISK_LEVELS", "SECURITY_RULE_IDS", "SecurityInstantSchema", "type SecurityRisk", "type SecurityRuleId"],
    "node:crypto": ["createHash"]
  },
  "delivery.ts": {
    "@jarvis/contracts": ["type MinimumResponseIntent", "type SecurityRisk"]
  },
  "flood.ts": {
    "@jarvis/contracts": ["type SecurityRisk"],
    "node:crypto": ["createHash"]
  },
  "index.ts": {
    "./alert-sink.ts": ["*"],
    "./alerts.ts": [
      "SecurityAlertTransitionError", "findSecurityAlertsByDedupeKeys", "getSecurityAlert", "listDeliverableSecurityAlerts", "listSecurityAlerts", "listStalledSecurityAlerts", "storedAlertScope", "toSecurityAlert", "type AlertUpsertOptions",
      "type AlertUpsertOutcome", "type DeliveryClaimLimits", "type SecurityAlertTransitionCode", "type StalledAlertGroup", "type StoredSecurityAlert"
    ],
    "./channel.ts": ["*"],
    "./delivery.ts": ["*"],
    "./flood.ts": ["*"],
    "./rate-limit.ts": ["*"],
    "./recorder.ts": ["*"],
    "./rules.ts": ["*"],
    "./store.ts": [
      "SecurityEventRejectedError", "SecurityEventStoreError", "asSecurityStoreError", "assertNoSecrets", "assertNoSecretsInComposedKey", "loadRecentSecurityEventActions", "loadSecurityEventById", "loadSecurityEventCorrelation",
      "loadSecurityEventWindow", "loadUnknownActionEvents", "sameSecurityEventContent", "type SecurityEventRejectCode", "type StoredSecurityEvent"
    ],
    "./triage.ts": ["*"]
  },
  "rate-limit.ts": {
    "@jarvis/contracts": [
      "SECURITY_RATE_LIMIT_CLASSES", "SecurityActorSchema", "SecurityEventSchema", "SecurityEventScopeSchema", "type SecurityActor", "type SecurityEvent", "type SecurityEventScope", "type SecurityRateLimitClass", "type SecurityRisk"
    ],
    "node:crypto": ["createHash"]
  },
  "recorder.ts": {
    "../db/pool.ts": ["withTenantTransaction"],
    "../services/tenant-catalog.ts": ["listAllTenantIds"],
    "./alert-sink.ts": ["type AlertDeliveryResult", "type AlertSink", "type SecurityAlertNotification"],
    "./alerts.ts": [
      "SecurityAlertTransitionError", "abandonStaleSecurityAlerts", "acknowledgeSecurityAlert", "claimSecurityAlertDelivery", "countRecentlyNotifiedSecurityAlerts", "deferSecurityAlertDelivery", "findSecurityAlertsByDedupeKeys",
      "listDeliverableSecurityAlerts", "listStalledSecurityAlerts", "markSecurityAlertNotified", "markSecurityAlertNotifyFailed", "resolveSecurityAlert", "storedAlertScope", "toSecurityAlert", "type AlertUpsertOutcome", "type StoredSecurityAlert", "upsertSecurityAlert"
    ],
    "./delivery.ts": ["DEFERRAL_CODE", "deliveryIntents", "resolveSecurityDeliveryConfig", "securityAlertNeverAbandoned", "securityDeliveryRank", "type SecurityDeliveryConfig"],
    "./flood.ts": ["decideSecurityFlood", "resolveSecurityFloodConfig", "securityFloodHardCap", "securityFloodMarkerId", "type SecurityFloodConfig"],
    "./rules.ts": [
      "SECURITY_RULES", "SECURITY_RULE_EFFECTIVE_SKEW_MS", "SECURITY_RULE_FUTURE_SKEW_MS", "SECURITY_RULE_MAX_EVENTS", "SECURITY_ZERO_EVENT_ID", "evaluateSecurityRules", "resolveSecurityRuleConfig", "securityScopeKey",
      "type ResolvedSecurityRuleConfig", "type SecurityAlertCandidate", "type SecurityRuleConfig", "type WindowedSecurityRuleId"
    ],
    "./store.ts": [
      "SecurityEventRejectedError", "asSecurityStoreError", "insertSecurityEvent", "loadRecentSecurityEventActions", "loadSecurityEventById", "loadSecurityEventCorrelation", "loadSecurityEventWindow", "loadUnknownActionEvents",
      "sameSecurityEventContent"
    ],
    "./triage.ts": ["DENY_ALL_SECURITY_ALERT_TRIAGE_AUTHORITY", "type SecurityAlertTriageAuthority"],
    "@jarvis/contracts": [
      "MINIMUM_RESPONSE_INTENTS", "SECURITY_EVENT_RESERVED_ACTIONS", "SECURITY_REF_PATTERN", "SecurityActorSchema", "SecurityAlertReasonCodeSchema", "SecurityEventSchema", "maxSecurityRisk", "type MinimumResponseIntent",
      "type SecurityActor", "type SecurityAlert", "type SecurityAlertReasonCode", "type SecurityAlertState", "type SecurityEvent", "type SecurityEventAction", "type SecurityEventScope", "type SecurityRisk", "type SecurityRuleId"
    ],
    "node:crypto": ["randomUUID"],
    "pg": ["type default as pg"]
  },
  "rules.ts": {
    "@jarvis/contracts": [
      "MINIMUM_RESPONSE_INTENTS", "SECURITY_EVENT_ACTIONS", "SecurityEventSchema", "SecurityEventScopeSchema", "maxSecurityRisk", "securityRiskRank", "type MinimumResponseIntent", "type SecurityEvent", "type SecurityEventAction",
      "type SecurityEventScope", "type SecurityRisk", "type SecurityRuleId"
    ]
  },
  "store.ts": {
    "../services/secret-scan-structured.ts": ["scanStructuredForSecrets"],
    "../services/secret-scan.ts": ["scanForSecrets"],
    "@jarvis/contracts": ["SECURITY_EVENT_ACTIONS", "SECURITY_EVENT_RESERVED_ACTIONS", "type SecurityEvent", "type SecurityEventAction"],
    "pg": ["type default as pg"]
  },
  "triage.ts": {
    "@jarvis/contracts": ["type SecurityActor", "type SecurityAlertReasonCode"]
  }
};

/** Bare pakker hele grafen (transitivt) har lov til å nå. */
const ALLOWED_BARE: ReadonlySet<string> = new Set(["@jarvis/contracts", "pg", "node:crypto", "zod"]);
const FORBIDDEN = /model-gateway|model_gateway|modelgateway|embedding|\bllm\b|openai|anthropic|ollama|provider-adapters|langfuse|@jarvis\/(memory|knowledge|tasks|tool-gateway|comms|executive|situations|expertise|context|self-modification|incidents|watchdog|policy)|node:(fs|net|http|https|child_process|dns|worker_threads|tls|dgram|vm)|undici|node-fetch|axios/i;

function closure(entry: string): { files: Set<string>; bare: Set<string>; all: Set<string> } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const all = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    for (const record of importRecords(parseTs(file))) {
      all.add(record.spec);
      if (record.spec.startsWith(".")) {
        const next = resolve(dirname(file), record.spec);
        if (existsSync(next)) queue.push(next);
      } else {
        bare.add(record.spec);
      }
    }
  }
  return { files, bare, all };
}

describe("1: importgrafen (K3: aldri modell, LLM eller embedding)", () => {
  it("hver fil i security-events er kjent: ingen ny fil uten at importene er pinnet her", () => {
    expect(sourceFiles().filter((f) => !(f in PINNED_IMPORTS)), "en ny fil i security-events: pinn importene i PINNED_IMPORTS og sett en policy i FILE_POLICY").toEqual([]);
    expect(Object.keys(PINNED_IMPORTS).filter((f) => !sourceFiles().includes(f)), "pinnet fil som ikke finnes").toEqual([]);
  });

  it("NAVNGITTE importer per fil er NØYAKTIG de pinnede (et nytt import, også et nytt navn fra en tillatt pakke, feller testen)", () => {
    for (const file of sourceFiles()) {
      const pinned = PINNED_IMPORTS[file];
      if (pinned === undefined) continue; // dekket av testen over
      const actual = importsBySpecifier(parseTs(join(PLANE_DIR, file)));
      const expected = Object.fromEntries(Object.entries(pinned).map(([spec, names]) => [spec, [...names].sort()]));
      expect(actual, file).toEqual(Object.fromEntries(Object.entries(expected).sort(([a], [b]) => (a < b ? -1 : 1))));
    }
  });

  it("ingen dynamisk import, require, import-type eller import = require i noen fil (alle importformer er statiske og pinnet)", () => {
    for (const file of [...sourceFiles().map((f) => join(PLANE_DIR, f)), CONTRACT]) {
      const nonStatic = importRecords(parseTs(file)).filter((r) => r.form !== "import" && r.form !== "export-from");
      expect(nonStatic, file).toEqual([]);
    }
  });

  it("barrelen har kun re-eksporter fra filene i mappen; `export *` bare fra filer uten skriving, og aldri fra alerts.ts eller store.ts", () => {
    const records = importRecords(parseTs(join(PLANE_DIR, BARREL)));
    for (const r of records) {
      expect(r.form, r.spec).toBe("export-from");
      expect(r.spec.startsWith("./"), r.spec).toBe(true);
      expect(sourceFiles(), r.spec).toContain(r.spec.slice(2));
      if (r.spec === "./alerts.ts" || r.spec === "./store.ts") expect(r.bindings.filter((b) => b === "*" || b.startsWith("* as ")), `${r.spec}: export * skjuler hvilke navn som slippes ut`).toEqual([]);
    }
  });

  it("den TRANSITIVE importgrafen fra hver fil (gjennom relative import, også ../services og ../db) når kun @jarvis/contracts, pg, node:crypto og zod", () => {
    for (const file of [...sourceFiles().map((f) => join(PLANE_DIR, f)), CONTRACT]) {
      const { bare, files } = closure(file);
      const extra = [...bare].filter((b) => !ALLOWED_BARE.has(b));
      expect(extra, `${file}: nye pakker i importgrafen`).toEqual([]);
      expect(files.size).toBeGreaterThanOrEqual(1);
    }
  });

  it("ingen sti eller pakke i grafen nevner modellgateway, LLM, embedding, leverandørkode, filsystem, nettverk eller underprosess", () => {
    for (const file of [...sourceFiles().map((f) => join(PLANE_DIR, f)), CONTRACT]) {
      const { all } = closure(file);
      expect([...all].filter((s) => FORBIDDEN.test(s)), file).toEqual([]);
    }
  });

  it("selve forbudsmønsteret er virksomt (kontroll: det fanger de navnene det skal)", () => {
    for (const bad of ["@jarvis/model-gateway", "../../model-gateway/src/router.ts", "openai", "@anthropic-ai/sdk", "./embedding-client.ts", "@jarvis/tool-gateway", "node:fs", "node:child_process", "node:vm", "ollama", "@jarvis/memory", "undici"]) {
      expect(FORBIDDEN.test(bad), bad).toBe(true);
    }
    for (const ok of ["@jarvis/contracts", "pg", "node:crypto", "./rules.ts", "../db/pool.ts", "zod"]) expect(FORBIDDEN.test(ok), ok).toBe(false);
  });

  it("kontrakten (`security-event.ts`) importerer kun zod", () => {
    expect(Object.keys(importsBySpecifier(parseTs(CONTRACT)))).toEqual(["zod"]);
  });

  it("kontroll: importfinneren fanger alle importformer (statisk, side-effekt, navngitt alias, namespace, export-from, import(), require, import-type)", () => {
    const sf = parseSnippet(
      [
        'import a, { b as c, type D } from "m1";',
        'import type { E } from "m2";',
        'import * as ns from "m3";',
        'import "m4";',
        'export { f } from "m5";',
        'export * from "m6";',
        "void import(`m7`);",
        "const mod = 'x'; void import(mod);",
        'const r = require("m8");',
        'type T = import("m9").X;'
      ].join("\n")
    );
    const by = importsBySpecifier(sf);
    expect(by["m1"]).toEqual(["b as c", "default as a", "type D"]);
    expect(by["m2"]).toEqual(["type E"]);
    expect(by["m3"]).toEqual(["* as ns"]);
    expect(by["m4"]).toEqual(["(side-effect)"]);
    expect(by["m5"]).toEqual(["f"]);
    expect(by["m6"]).toEqual(["*"]);
    expect(by["m7#dynamic"]).toEqual(["(dynamic)"]);
    expect(by["<dynamic>#dynamic"]).toEqual(["(dynamic)"]);
    expect(by["m8#require"]).toEqual(["(require)"]);
    expect(by["m9#import-type"]).toEqual(["(import-type)"]);
  });
});

/** Uttrykk som er forbudt overalt i kjernen: dynamisk kode, globalt objekt/klokke/tilfeldighet-lekkasje, nettverk, filsystem, underprosess og omgåelser via `constructor`. */
const ALWAYS: readonly string[] = [
  "globalThis", "global", "performance", "eval", "Function", "getRandomValues", "require", "fetch", "guardedFetch", "XMLHttpRequest", "WebSocket", "spawn", "exec", "execFile", "execSync", "readFile", "readFileSync", "writeFile", "writeFileSync",
  "Proxy", "Reflect", "import()", "import.meta", ".constructor", "process.env", "process.binding", "process.nextTick", "Object.constructor", '"constructor"', '"eval"', '"Function"', '"globalThis"', '"child_process"', '"node:child_process"',
  '"node:fs"', '"fs"', '"node:vm"', '"vm"', '"node:worker_threads"', '"worker_threads"', '"__proto__"',
  // NF-4: verktøy for å bygge tekst av biter (et forbudt navn, en SQL-setning, en modulsti), og et beregnet oppslagsnøkkel bygget av tekst
  ".join()", ".concat()", ".repeat()", ".fromCharCode()", ".fromCodePoint()", "atob", "btoa", "Buffer", "TextDecoder", "[computed]",
  // NF-13 (delta-review 2): `.replace`/`.replaceAll` bygger tekst (GR19), `Intl` gir klokken uten `Date` (GR08), `createRequire` gir en `require` vakten ikke ser (GR11), og `for await`/`await using` venter uten `await`-uttrykk eller `async` (GR09)
  ".replace()", ".replaceAll()", "Intl", "createRequire", "for-await", "await-using"
];
const NO_IO: readonly string[] = ["process", "console", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "randomUUID", "randomBytes", "randomInt", "AbortController"];
/** `Date(alias)` og `Math(alias)` (NF-4): `Date`/`Math` som verdi (`const D = Date; D.now()`) gir klokke/tilfeldighet uten at `Date.now`/`Math.random` står skrevet. */
const NO_ALIAS: readonly string[] = ["Date(alias)", "Math(alias)"];
const NO_CLOCK: readonly string[] = ["Date.now", "Math.random", "new Date()", "Date()", ...NO_ALIAS];
/** RENE filer: regelmotor, flomregler, leveringsregler og triageporten: ingen klokke, tilfeldighet, I/O, async eller tidtaker. */
const PURE: readonly string[] = [...ALWAYS, ...NO_IO, ...NO_CLOCK, "await", "async", "Promise"];
/** Lagringslaget: SQL er databasens klokke (`now()`); ingen klokke, tilfeldighet eller I/O i koden. Async er lov (pg). */
const STORAGE: readonly string[] = [...ALWAYS, ...NO_IO, ...NO_CLOCK];

/**
 * Policytabellen: hva hver fil IKKE kan inneholde (utover ALWAYS). `recorder.ts` er orkestratoren (async, klokke til å stemple og tidtaker til leveringsfristen, UUID til id-er); `channel.ts` har klokken sin injisert (standard `Date.now`) men ingen prosess/konsoll;
 * `rate-limit.ts` er et minne-telleverk med injisert klokke.
 */
const FILE_POLICY: Readonly<Record<string, readonly string[]>> = {
  "alert-sink.ts": PURE.filter((t) => t !== "Promise"),
  "alerts.ts": STORAGE,
  "channel.ts": [...ALWAYS, ...NO_ALIAS, "process", "console", "randomUUID", "randomBytes", "randomInt", "Math.random", "setImmediate", "queueMicrotask"],
  "delivery.ts": PURE,
  "flood.ts": PURE,
  "index.ts": PURE,
  // standardklokken er hrtime (`process.hrtime`, tillatt kun her): ingen veggklokke (`Date.now`, `new Date()`), ingen tilfeldighet, ingen tidtaker (B LOW 1: veggklokken kan hoppe og fryse vinduene)
  "rate-limit.ts": [...ALWAYS, ...NO_CLOCK, "console", "randomUUID", "randomBytes", "randomInt", "setTimeout", "setInterval", "setImmediate", "queueMicrotask"],
  "recorder.ts": [...ALWAYS, ...NO_ALIAS, "process", "Math.random"],
  "rules.ts": PURE,
  "store.ts": STORAGE,
  // porten har en async metode (`authorize` returnerer et løfte): `Promise` som TYPE er lov, men ingen `async`/`await` og ingen klokke
  "triage.ts": PURE.filter((t) => t !== "Promise")
};
const tokenNames = (sf: ReturnType<typeof parseTs>): string[] => tokensOf(sf).map((t) => t.slice(0, t.lastIndexOf("@")));

describe("2: forbudte uttrykk per fil (AST: ikke tekstsøk)", () => {
  it("hver fil har en policy", () => {
    expect(sourceFiles().filter((f) => !(f in FILE_POLICY))).toEqual([]);
  });

  for (const file of Object.keys(FILE_POLICY)) {
    it(`${file}: ingen av de forbudte uttrykkene (kommentarer og vanlige strenger medregnes ikke; navn som egenskap er ikke en referanse)`, () => {
      const banned = new Set(FILE_POLICY[file]);
      const found = tokensOf(parseTs(join(PLANE_DIR, file))).filter((t) => banned.has(t.slice(0, t.lastIndexOf("@"))));
      expect(found, `${file}: forbudt uttrykk`).toEqual([]);
    });
  }

  it("regelmotoren, flomreglene, leveringsreglene og triageporten er RENE: ingen klokke, tilfeldighet, async, tidtaker, prosess eller konsoll (B MEDIUM-2: også `performance`, `globalThis` og `Date.now` via alias)", () => {
    for (const file of ["rules.ts", "flood.ts", "delivery.ts", "triage.ts"]) {
      const names = new Set(tokenNames(parseTs(join(PLANE_DIR, file))));
      for (const forbidden of ["Date.now", "new Date()", "Date()", "Math.random", "performance", "globalThis", "process", "async", "await", "setTimeout", "console", "randomUUID", "eval", "Function", "import()"]) {
        expect(names.has(forbidden), `${file}: ${forbidden}`).toBe(false);
      }
      if (file !== "triage.ts") expect(names.has("Promise"), `${file}: Promise`).toBe(false);
    }
  });

  it("rules.ts importerer KUN @jarvis/contracts; flood.ts kun contracts og node:crypto (sha256 av en fast streng)", () => {
    expect(Object.keys(importsBySpecifier(parseTs(join(PLANE_DIR, "rules.ts"))))).toEqual(["@jarvis/contracts"]);
    expect(Object.keys(importsBySpecifier(parseTs(join(PLANE_DIR, "flood.ts"))))).toEqual(["@jarvis/contracts", "node:crypto"]);
  });

  it("kontroll: finneren fanger omgåelsene review B fant (eval-alias, globalThis-oppslag, dynamisk import, performance, constructor-kjede, getRandomValues)", () => {
    const control: Array<[string, string, string]> = [
      ["eval-alias", "const e = eval; void e;", "eval"],
      ["globalThis-oppslag", 'const t = globalThis["Date"]["now"]();', "globalThis"],
      ["globalThis.fetch-alias", "const f = globalThis.fetch; void f;", "globalThis"],
      ["dynamisk import med malstreng", "void import(`@jarvis/model-gateway`);", "import()"],
      ["dynamisk import med variabel", "const m = ['a', 'b'].join('/'); void import(m);", "import()"],
      ["performance.now", "const t = performance.now(); void t;", "performance"],
      ["Function-konstruktør", "const f = new Function('return 1'); void f;", "Function"],
      ["constructor-kjede", "const g = (() => 1).constructor('return process')(); void g;", ".constructor"],
      ["constructor via streng", "const g = x['constructor']; void g;", '"constructor"'],
      ["getRandomValues", "crypto.getRandomValues(new Uint8Array(4));", "getRandomValues"],
      ["Date.now", "const n = Date.now(); void n;", "Date.now"],
      ["new Date()", "const n = new Date(); void n;", "new Date()"],
      ["Date()", "const n = Date(); void n;", "Date()"],
      ["Math.random", "const r = Math.random(); void r;", "Math.random"],
      ["process.env", "const v = process.env['X']; void v;", "process.env"],
      ["require", "const m = require('node:fs'); void m;", "require"],
      ["await", "async function f() { await g(); }", "await"],
      ["import.meta", "const u = import.meta.url; void u;", "import.meta"],
      ["fetch", "void fetch('x');", "fetch"],
      ["child_process-streng", "const c = 'child_process'; void c;", '"child_process"'],
      // NF-4 (delta-reviewens GN01-GN04): alias av Date/Math, tekst bygget av biter, beregnet oppslagsnøkkel, process.<annet enn hrtime>
      ["GN02 Date-alias", "const D = Date; const t = D.now(); void t;", "Date(alias)"],
      ["Date i destrukturering", "const { now } = Date; void now;", "Date(alias)"],
      ["Date som argument", "void Reflect.get(Date, 'now');", "Date(alias)"],
      ["GN03 Math-alias", "const M = Math; const r = M.random(); void r;", "Math(alias)"],
      ["Math som argument", "void Object.getOwnPropertyDescriptor(Math, 'random');", "Math(alias)"],
      ["GN01 join bygger tekst", "const k = ['con', 'structor'].join(''); void k;", ".join()"],
      ["concat bygger tekst", "const k = 'con'.concat('structor'); void k;", ".concat()"],
      ["repeat bygger tekst", "const k = 'ab'.repeat(2); void k;", ".repeat()"],
      ["fromCharCode bygger tekst", "const k = String.fromCharCode(99, 111); void k;", ".fromCharCode()"],
      ["fromCodePoint bygger tekst", "const k = String.fromCodePoint(99); void k;", ".fromCodePoint()"],
      ["atob", "const k = atob('Y29u'); void k;", "atob"],
      ["btoa", "const k = btoa('x'); void k;", "btoa"],
      ["Buffer", "const k = Buffer.from('x', 'base64'); void k;", "Buffer"],
      ["TextDecoder", "const k = new TextDecoder(); void k;", "TextDecoder"],
      ["GN01 beregnet nøkkel av tekst (+)", "const g = x['con' + 'structor']; void g;", "[computed]"],
      ["beregnet nøkkel av malstreng", "const g = x[`con${'structor'}`]; void g;", "[computed]"],
      ["beregnet nøkkel av String(...)", "const g = x[String(f())]; void g;", "[computed]"],
      ["beregnet nøkkel av tekstmetode", "const g = x[name.slice(0, 3)]; void g;", "[computed]"],
      ["beregnet nøkkel av toLowerCase", "const g = x[name.toLowerCase()]; void g;", "[computed]"],
      ["GN04 process.getBuiltinModule", "const m = process.getBuiltinModule('x'); void m;", "process.getBuiltinModule"],
      ["process.dlopen", "process.dlopen(a, b);", "process.dlopen"],
      ["process[...]", "const m = process['binding']; void m;", "process[]"],
      // NF-13 (delta-review 2): GR06 til GR09, GR11 og GR19
      ["GR06 new Date(...spredning) er klokken", "const n = new Date(...args); void n;", "new Date()"],
      ["GR06 spredningen gir også alias-token", "const n = new Date(...args); void n;", "Date(alias)"],
      ["GR07 subklasse av Date", "class L extends Date {} const n = new L(); void n;", "Date(alias)"],
      ["GR08 Intl.DateTimeFormat", "const f = new Intl.DateTimeFormat('en').format(); void f;", "Intl"],
      ["GR09 for await", "async function f(xs: AsyncIterable<number>) { for await (const x of xs) { void x; } }", "for-await"],
      ["await using", "async function g() { await using r = getResource(); void r; }", "await-using"],
      ["GR11 createRequire", "import { createRequire } from 'node:module'; const r = createRequire(import.meta.url); void r;", "createRequire"],
      ["GR19 replace bygger tekst", "const s = 'UPDAXX x'.replace('XX', 'TE'); void s;", ".replace()"],
      ["replaceAll bygger tekst", "const s = 'UPDAXX x'.replaceAll('XX', 'TE'); void s;", ".replaceAll()"]
    ];
    for (const [name, code, token] of control) expect(tokenNames(parseSnippet(code)), name).toContain(token);
    // og det rene er ikke flagget: en dato fra et tall, en parse, egenskaper med samme navn som globaler, kommentarer; NF-4: Date/Math i de TILLATTE formene (statiske funksjoner, `new Date(arg)`, `instanceof`, typer), vanlige oppslag (variabel, egenskap, tall, indeks minus én)
    const clean = parseSnippet(
      [
        "// eval globalThis performance Date.parse() import('x')",
        "const d = new Date(5); const p = Date.parse('2026-01-01T00:00:00.000Z'); const o = { window: 1, process: 2 }; const q = o.process + Math.floor(1.5);",
        "class K { constructor(readonly a: number) {} }",
        "const s = 'plain text with eval and globalThis in it'; void [d, p, q, s, K];",
        "const isDate = (v: unknown): v is Date => v instanceof Date; const t: Date | null = null; const u = Date.UTC(2026, 0, 1); const m = Math.max(Math.min(1, 2), Math.abs(-3)) + Math.round(1.4);",
        "const arr = [1, 2, 3]; const last = arr[arr.length - 1]; const k = 'a'; const labels: Record<string, number> = { a: 1 }; const v = labels[k]; const w = labels[o.window as unknown as string]; void [isDate, t, u, m, last, v, w];",
        "const index = new Map<string, number>(); const row = arr[index.get('a') as number]; const second = arr[Math.floor(1.5)]; void [row, second];",
        // NF-13: tillatte former som ikke skal felles: `new Date(tall, ...rest)` (første argument er ikke en spredning), `interface X extends Date` (en type), og en vanlig `for`-løkke og `await` i en kommentar
        "const e = new Date(2026, ...[0, 1]); interface DateLike extends Date { readonly tag: string } const f = (d: DateLike): number => d.getTime(); for (const x of [1, 2]) { void x; } // for await replace Intl createRequire\nvoid [e, f];"
      ].join("\n")
    );
    expect(tokenNames(clean)).toEqual([]);
    // Date.now og Math.random har sine EGNE tokens (filbestemt: recorderen og kanalen har lov til veggklokken som standard), ikke et alias-token
    expect(tokenNames(parseSnippet("const n = Date.now(); void n;"))).toEqual(["Date.now"]);
    expect(tokenNames(parseSnippet("const r = Math.random(); void r;"))).toEqual(["Math.random"]);
  });

  it("NF-4: `process` brukes i rate-limit.ts KUN som `process.hrtime` (antall referanser = antall `process.hrtime`; ingen `process.<annet>` og ingen `process[...]`), og i ingen annen fil i mappen", () => {
    const names = tokenNames(parseTs(join(PLANE_DIR, "rate-limit.ts")));
    const refs = names.filter((t) => t === "process").length;
    expect(refs, "rate-limit.ts bruker process (hrtime-klokken)").toBeGreaterThan(0);
    expect(refs, "hver process-referanse er process.hrtime").toBe(names.filter((t) => t === "process.hrtime").length);
    expect(names.filter((t) => t.startsWith("process.") && t !== "process.hrtime")).toEqual([]);
    expect(names).not.toContain("process[]");
    for (const file of sourceFiles().filter((f) => f !== "rate-limit.ts")) expect(tokenNames(parseTs(join(PLANE_DIR, file))).filter((t) => t === "process" || t.startsWith("process.") || t === "process[]"), file).toEqual([]);
  });

  it("NF-4 kontroll: en `process`-alias eller et annet `process.<navn>` i en fil som har lov til hrtime ville felt av tellingen (antall `process` er ikke lik antall `process.hrtime`)", () => {
    const ok = tokenNames(parseSnippet("const a = process.hrtime.bigint(); const b = process.hrtime.bigint(); void [a, b];"));
    expect(ok.filter((t) => t === "process").length).toBe(ok.filter((t) => t === "process.hrtime").length);
    for (const bad of ["const p = process; const x = p.hrtime.bigint(); void x;", "const m = process.getBuiltinModule('x'); void m;", "const h = process.hrtime.bigint(); const e = process.exit; void [h, e];"]) {
      const names = tokenNames(parseSnippet(bad));
      const same = names.filter((t) => t === "process").length === names.filter((t) => t === "process.hrtime").length && names.filter((t) => t.startsWith("process.") && t !== "process.hrtime").length === 0;
      expect(same, bad).toBe(false);
    }
  });
});

const READ_WRITE_VERBS = new Set(["insert", "update"]);
const writesIn = (file: string): Array<SqlWrite & { file: string; fn: string }> => {
  const out: Array<SqlWrite & { file: string; fn: string }> = [];
  for (const expr of stringExprs(parseTs(join(PLANE_DIR, file)))) for (const w of sqlWrites(normalizeSql(expr.text))) out.push({ ...w, file, fn: expr.fn });
  return out;
};

interface ExpectedWrite { file: string; fn: string; verb: "insert" | "update"; table: "security_events" | "security_alerts"; columns: readonly string[]; must: readonly string[] }
/** PINNET: HVER SQL-skriving mot sikkerhetstabellene: funksjon, verb, kolonner og forutsetninger. En ny, endret eller fjernet skriving feller testen og må føres hit bevisst. */
const EXPECTED_WRITES: readonly ExpectedWrite[] = [
  {
    file: "store.ts", fn: "insertSecurityEvent", verb: "insert", table: "security_events",
    columns: ["tenant_id", "event_id", "scope", "action", "risk", "reason", "source", "actor_kind", "actor_ref", "device_ref", "correlation_id", "occurred_at", "detail", "schema_version"],
    must: ["on conflict (tenant_id, event_id) do nothing"]
  },
  {
    file: "alerts.ts", fn: "upsertSecurityAlert", verb: "insert", table: "security_alerts",
    columns: ["tenant_id", "alert_id", "scope", "rule_id", "dedupe_key", "severity", "first_event_id", "event_count", "window_start", "window_end", "minimum_response"],
    must: ["on conflict (tenant_id, dedupe_key) where state <> 'resolved' do nothing"]
  },
  // upsert utvider KUN opp (databasetriggeren avviser alt annet): alvor, antall, vindusslutt og intensjoner
  { file: "alerts.ts", fn: "upsertSecurityAlert", verb: "update", table: "security_alerts", columns: ["severity", "event_count", "window_end", "minimum_response"], must: ["where tenant_id = $1 and alert_id = $2"] },
  {
    file: "alerts.ts", fn: "acknowledgeSecurityAlert", verb: "update", table: "security_alerts", columns: ["state", "acknowledged_at", "acknowledged_by_kind", "acknowledged_by_ref", "acknowledged_reason"],
    must: ["set state = 'acknowledged'", "where tenant_id = $1 and alert_id = $2 and state = 'open'"]
  },
  {
    file: "alerts.ts", fn: "resolveSecurityAlert", verb: "update", table: "security_alerts", columns: ["state", "resolved_at", "resolved_by_kind", "resolved_by_ref", "resolved_reason"],
    must: ["set state = 'resolved'", "where tenant_id = $1 and alert_id = $2 and state = 'acknowledged'"]
  },
  // lease: ETT claim-uttrykk, kun leasen skrives, og samme «kan sendes nå»-predikat som listingen
  { file: "alerts.ts", fn: "claimSecurityAlertDelivery", verb: "update", table: "security_alerts", columns: ["notify_lease_until"], must: ["where tenant_id = $1 and alert_id = $2 and ${}", "returning"] },
  {
    file: "alerts.ts", fn: "markSecurityAlertNotified", verb: "update", table: "security_alerts",
    columns: ["notified_at", "notify_attempts", "notify_last_attempt_at", "notify_last_error", "notify_lease_until", "notify_next_attempt_at"],
    must: ["where tenant_id = $1 and alert_id = $2 and notified_at is null and state <> 'resolved'"]
  },
  {
    file: "alerts.ts", fn: "markSecurityAlertNotifyFailed", verb: "update", table: "security_alerts", columns: ["notify_attempts", "notify_last_attempt_at", "notify_last_error", "notify_lease_until", "notify_next_attempt_at"],
    must: ["where tenant_id = $1 and alert_id = $2 and notified_at is null and state <> 'resolved'", "least($4::int, (2 ^ least(notify_attempts + 1, 12))::int)"]
  },
  // utsettelse er IKKE et forsøk: forsøksteller og pause skrives aldri her
  {
    file: "alerts.ts", fn: "deferSecurityAlertDelivery", verb: "update", table: "security_alerts", columns: ["notify_deferred_count", "notify_lease_until", "notify_last_error"],
    must: ["where tenant_id = $1 and alert_id = $2 and notified_at is null and state <> 'resolved'"]
  },
  // oppgivelse: kun åpne lav/medium-varsler, synlig stempel
  {
    file: "alerts.ts", fn: "abandonStaleSecurityAlerts", verb: "update", table: "security_alerts", columns: ["notify_abandoned_at", "notify_lease_until"],
    must: ["state = 'open' and severity in ('low', 'medium')", "where a.tenant_id = $1 and a.alert_id = due.alert_id", "for update skip locked"]
  }
];

describe("3: skrivevakten - ingen KJENT vei til å slette, omskrive eller undertrykke en hendelse eller et varsel (en snubletråd over `<pakke>/src`; den reelle grensen er databasen)", () => {
  it("kontroll: skrivefinneren fanger skjemakvalifisert, sitert, aliaset og CTE-skriving, og lar lesing være i fred", () => {
    const writes: Array<[string, boolean]> = [
      ["UPDATE public.security_alerts SET severity = 'low' WHERE tenant_id = $1", true],
      ['UPDATE "public"."security_alerts" SET severity = $1', true],
      ["UPDATE security_alerts AS a SET severity = $1 FROM due WHERE a.tenant_id = $1", true],
      ["WITH due AS (SELECT 1) UPDATE security_alerts a SET severity = 'x' FROM due", true],
      ["INSERT INTO public . security_events (a) VALUES (1)", true],
      ["DELETE FROM security_events", true],
      ["DELETE FROM public.security_alerts WHERE true", true],
      ["TRUNCATE TABLE ONLY security_events", true],
      ["COPY security_alerts FROM stdin", true],
      ["MERGE INTO security_alerts USING x ON true", true],
      ["ALTER TABLE security_alerts DISABLE TRIGGER ALL", true],
      ["DROP TABLE security_events", true],
      ["CREATE TRIGGER x BEFORE UPDATE ON security_alerts FOR EACH ROW EXECUTE FUNCTION f()", true],
      ["GRANT DELETE ON security_events TO jarvis_app", true],
      ["REVOKE ALL ON TABLE security_alerts FROM jarvis_app", true],
      ["SELECT * FROM security_alerts WHERE tenant_id = $1 FOR UPDATE", false],
      ["SELECT count(*) FROM security_events", false],
      ["SELECT * FROM security_alerts FOR UPDATE OF security_alerts SKIP LOCKED", false],
      ["UPDATE messages SET x = 1", false]
    ];
    for (const [text, expected] of writes) expect(sqlWrites(normalizeSql(text)).length > 0, text).toBe(expected);
    // kolonnene leses ut også med alias og med funksjonskall i SET
    const [u] = sqlWrites(normalizeSql("UPDATE public.security_alerts a SET notify_next_attempt_at = now() + make_interval(mins => LEAST($4::int, 2)), severity = 'x' WHERE a.tenant_id = $1"));
    expect(u?.columns).toEqual(["notify_next_attempt_at", "severity"]);
    // strengsammensetning og malstreng settes sammen før SQL leses (en skriving kan ikke deles opp for å skjule seg)
    const split = parseSnippet("const q = 'UPDATE public.' + 'security_' + `alerts SET x = 1`; void q;");
    expect(stringExprs(split).flatMap((e) => sqlWrites(normalizeSql(e.text))).map((w) => `${w.verb}:${w.table}`)).toEqual(["update:security_alerts"]);
    // NF-4 (GN05, GN10): en tekstliste satt sammen med `.join` leses som ÉN streng (også i en kjede og med skilletegn); en vanlig `.join` over et uttrykk eller en liste uten tekstbiter er ikke SQL
    const joined = parseSnippet("const q = ['UPD', 'ATE public.security_alerts SET severity = 1 WHERE tenant_id = $1'].join(''); void q;");
    expect(stringExprs(joined).flatMap((e) => sqlWrites(normalizeSql(e.text))).map((w) => `${w.verb}:${w.table}`)).toEqual(["update:security_alerts"]);
    const joinedSep = parseSnippet("const q = ['DELETE', 'FROM', 'security_events'].join(' ') + ' WHERE true'; void q;");
    expect(stringExprs(joinedSep).flatMap((e) => sqlWrites(normalizeSql(e.text))).map((w) => `${w.verb}:${w.table}`)).toEqual(["delete:security_events"]);
    const nested = parseSnippet("const t = 'security_alerts'; const q = ['INSERT INTO ', t, ' (tenant_id) VALUES ($1)'].join(''); void q;");
    expect(stringExprs(nested).flatMap((e) => sqlWrites(normalizeSql(e.text)))).toEqual([]); // tabellnavnet er en variabel: ikke lesbart (kjent grense; en dynamisk tabell i en skriving er forbudt i seg selv)
    const ordinary = parseSnippet("const parts = ['a', 'b']; const q = parts.map((p) => p.trim()).join(', '); const r = [x, y].join(','); void [q, r];");
    expect(stringExprs(ordinary).flatMap((e) => sqlWrites(normalizeSql(e.text)))).toEqual([]);
    expect(stringExprs(joined)).toHaveLength(1); // den sammensatte teksten, ikke i tillegg hver bit for seg
  });

  it("nøyaktig de pinnede skrivingene finnes (funksjon, verb, tabell og kolonner), og ingen annen: en ny, endret eller fjernet skriving feller testen", () => {
    const found = sourceFiles().flatMap(writesIn).map((w) => ({ file: w.file, fn: w.fn, verb: w.verb, table: w.table, columns: w.columns }));
    const expected = EXPECTED_WRITES.map((w) => ({ file: w.file, fn: w.fn, verb: w.verb, table: w.table, columns: [...w.columns] }));
    const key = (w: { file: string; fn: string; verb: string }): string => `${w.file}:${w.fn}:${w.verb}`;
    expect(found.sort((a, b) => (key(a) < key(b) ? -1 : 1))).toEqual(expected.sort((a, b) => (key(a) < key(b) ? -1 : 1)));
  });

  it("hver pinnede skriving har sine forutsetninger i samme setning (tenant-avgrensning, riktig tilstand, kun ikke-leverte og ikke-løste)", () => {
    for (const exp of EXPECTED_WRITES) {
      const w = writesIn(exp.file).find((x) => x.fn === exp.fn && x.verb === exp.verb);
      expect(w, `${exp.file}:${exp.fn}:${exp.verb}`).toBeDefined();
      for (const fragment of exp.must) expect(w!.whole, `${exp.fn}: ${fragment}`).toContain(fragment);
    }
  });

  it("ingen annet verb enn INSERT og UPDATE, ingen DDL og ingen rettighetsendring noe sted i mappen; `ON CONFLICT ... DO UPDATE` finnes ikke", () => {
    const all = sourceFiles().flatMap(writesIn);
    expect(all.filter((w) => !READ_WRITE_VERBS.has(w.verb)).map((w) => `${w.file}:${w.fn}:${w.verb}`), "DELETE/TRUNCATE/DROP/ALTER/CREATE/GRANT/REVOKE/COPY/MERGE/LOCK").toEqual([]);
    const text = sourceFiles().flatMap((f) => stringExprs(parseTs(join(PLANE_DIR, f))).map((e) => normalizeSql(e.text))).join("\n");
    expect(/\bdo\s+update\b/.test(text), "DO UPDATE").toBe(false);
    // en skriving med dynamisk tabellnavn kan ikke leses av vakten: forbudt
    expect(/\b(?:insert\s+into|update|delete\s+from|truncate(?:\s+table)?)\s+\$\{\}/.test(text), "skriving med dynamisk tabellnavn").toBe(false);
  });

  it("ingen omgåelse i noen streng: ingen erasure-bryter, ingen session_replication_role, ingen DISABLE TRIGGER, ingen SET ROLE, ingen set_config av tenant", () => {
    const text = sourceFiles().flatMap((f) => stringExprs(parseTs(join(PLANE_DIR, f))).map((e) => normalizeSql(e.text))).join("\n");
    for (const re of [/erasure_in_progress/, /session_replication_role/, /disable\s+trigger/, /\bset\s+role\b/, /\bset\s+session\s+authorization\b/, /enable\s+replica/, /\bset_config\s*\(/, /\bset\s+local\b/, /\bsecurity\s+definer\b/]) {
      expect(re.test(text), String(re)).toBe(false);
    }
  });

  it("`security_events` skrives KUN ved INSERT, i store.ts, nøyaktig én gang; aldri UPDATE; `security_alerts` får nøyaktig én INSERT og åtte UPDATE, alle i alerts.ts", () => {
    const all = sourceFiles().flatMap(writesIn);
    const count = (table: string, verb: string, file: string): number => all.filter((w) => w.table === table && w.verb === verb && w.file === file).length;
    expect(count("security_events", "insert", "store.ts")).toBe(1);
    expect(all.filter((w) => w.table === "security_events").length).toBe(1);
    expect(count("security_alerts", "insert", "alerts.ts")).toBe(1);
    expect(count("security_alerts", "update", "alerts.ts")).toBe(8);
    expect(all.filter((w) => w.table === "security_alerts").length).toBe(9);
    expect(all.filter((w) => w.file !== "alerts.ts" && w.file !== "store.ts")).toEqual([]);
  });

  it("tilstanden endres KUN av acknowledge (open -> acknowledged) og resolve (acknowledged -> resolved)", () => {
    const setters = sourceFiles().flatMap(writesIn).filter((w) => w.verb === "update" && w.columns.includes("state"));
    expect(setters.map((w) => w.fn).sort()).toEqual(["acknowledgeSecurityAlert", "resolveSecurityAlert"]);
  });

  it("«kan sendes nå»-predikatet holder invariantene: ikke levert, ikke løst, høyt/kritisk gis aldri opp, lease og pause respekteres (samme predikat for claim og listing)", () => {
    const exprs = stringExprs(parseTs(join(PLANE_DIR, "alerts.ts"))).filter((e) => e.fn === "deliverablePredicate").map((e) => normalizeSql(e.text));
    expect(exprs).toHaveLength(1);
    const predicate = exprs[0] as string;
    for (const fragment of [
      "notify_required and notified_at is null and state <> 'resolved'",
      "(state = 'open' or severity in ('high', 'critical'))",
      "(severity in ('high', 'critical') or (notify_abandoned_at is null and notify_attempts < $${} and created_at > now() - make_interval(secs => $${}::double precision)))",
      "(notify_lease_until is null or notify_lease_until <= now())",
      "(notify_next_attempt_at is null or notify_next_attempt_at <= now())"
    ]) expect(predicate, fragment).toContain(fragment);
    const callers = sourceFiles().flatMap((f) => [...(callGraph(parseTs(join(PLANE_DIR, f))).entries())].filter(([, called]) => called.has("deliverablePredicate")).map(([from]) => `${f}:${from}`)).sort();
    expect(callers).toEqual(["alerts.ts:claimSecurityAlertDelivery", "alerts.ts:listDeliverableSecurityAlerts"]);
  });

  it("ingen modul utenfor security-events skriver til tabellene (AST over alle kildefiler under `<pakke>/src` i apps, modules, packages og ops, ikke tester og ikke filer utenfor `src` som `ops/security/*.mjs`: også skjemakvalifisert og sammensatt)", () => {
    const offenders: string[] = [];
    for (const file of allSourceFiles()) {
      if (file.startsWith(PLANE_DIR + sep)) continue;
      let sf;
      try {
        sf = parseTs(file);
      } catch {
        continue;
      }
      for (const expr of stringExprs(sf)) if (sqlWrites(normalizeSql(expr.text)).length > 0) offenders.push(`${file.slice(ROOT.length + 1)}:${expr.line}`);
    }
    expect(offenders, "kun modules/core/src/security-events skal skrive til security_events/security_alerts (produsentene går via recorderen)").toEqual([]);
  });
});

/** Skrivefunksjoner = eksporterte funksjoner i alerts.ts/store.ts som skriver (direkte, eller via en hjelper i samme fil, til fikspunkt). */
function writerFunctions(file: string): string[] {
  const sf = parseTs(join(PLANE_DIR, file));
  const writers = new Set<string>();
  for (const expr of stringExprs(sf)) if (sqlWrites(normalizeSql(expr.text)).length > 0) writers.add(expr.fn);
  const graph = callGraph(sf);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [fn, called] of graph) {
      if (!writers.has(fn) && [...called].some((c) => writers.has(c))) {
        writers.add(fn);
        changed = true;
      }
    }
  }
  return exportedFunctionNames(sf).filter((n) => writers.has(n));
}
const WRITERS: readonly string[] = [...writerFunctions("alerts.ts"), ...writerFunctions("store.ts")].sort();
const strip = (binding: string): string => binding.replace(/^type /, "").replace(/ as .*$/, "");

/**
 * IDENTITETSKONTROLL (NF-4/GN18): alle verdier (en eksport selv, dens egne egenskaper, og deres egne egenskaper: to nivåer under eksporten; også `prototype`, statiske felt og symboler) som er IDENTISKE med en rå skrivefunksjon. Å sjekke bare eksportnavnene ville
 * ikke funnet `export const leak = { upsertSecurityAlert }`. En getter som kaster hoppes over (kjent grense).
 */
function leaksOf(root: object, writers: ReadonlyMap<unknown, string>, maxDepth = 2): string[] {
  const hits: string[] = [];
  const best = new Map<unknown, number>();
  const children = (value: object, path: string, depth: number): void => {
    for (const key of Reflect.ownKeys(value)) {
      let child: unknown;
      try {
        child = (value as Record<PropertyKey, unknown>)[key];
      } catch {
        continue;
      }
      visit(child, path === "" ? String(key) : `${path}.${String(key)}`, depth);
    }
  };
  const visit = (value: unknown, path: string, depth: number): void => {
    if (writers.has(value)) {
      hits.push(`${path} === ${writers.get(value)}`);
      return;
    }
    if ((typeof value !== "object" && typeof value !== "function") || value === null || depth >= maxDepth) return;
    const prior = best.get(value);
    if (prior !== undefined && prior <= depth) return;
    best.set(value, depth);
    children(value, path, depth + 1);
  };
  children(root, "", 0);
  return hits.sort();
}

describe("4: kallsted-vakt - kun recorder.ts kaller skrivefunksjonene", () => {
  it("skrivefunksjonene er funnet (vakten er ikke stille tom)", () => {
    expect(WRITERS).toEqual([
      "abandonStaleSecurityAlerts", "acknowledgeSecurityAlert", "claimSecurityAlertDelivery", "deferSecurityAlertDelivery", "insertSecurityEvent", "markSecurityAlertNotified", "markSecurityAlertNotifyFailed", "resolveSecurityAlert",
      "upsertSecurityAlert"
    ]);
  });

  it("kun recorder.ts importerer en skrivefunksjon, og ingen fil bruker `import *` eller `export *` mot alerts.ts/store.ts (som ville skjult hvilke navn som brukes)", () => {
    for (const file of sourceFiles()) {
      for (const r of importRecords(parseTs(join(PLANE_DIR, file)))) {
        if (r.spec !== "./alerts.ts" && r.spec !== "./store.ts") continue;
        const names = r.bindings.map(strip);
        expect(names.filter((n) => n === "*" || r.bindings.some((b) => b.startsWith("* as "))), `${file} -> ${r.spec}: namespace/export *`).toEqual([]);
        if (file !== "recorder.ts") expect(names.filter((n) => WRITERS.includes(n)), `${file} importerer en skrivefunksjon fra ${r.spec}`).toEqual([]);
      }
    }
    expect(importsBySpecifier(parseTs(join(PLANE_DIR, "recorder.ts")))["./alerts.ts"]?.map(strip)).toEqual(expect.arrayContaining(["upsertSecurityAlert", "claimSecurityAlertDelivery"]));
  });

  it("recorder.ts har ingen SQL-skriving selv (alle skrivinger går via alerts.ts og store.ts), og store.ts importerer ingen skrivefunksjon fra alerts.ts og omvendt for hendelseslageret", () => {
    expect(writesIn("recorder.ts")).toEqual([]);
    const fromStore = importsBySpecifier(parseTs(join(PLANE_DIR, "alerts.ts")))["./store.ts"]?.map(strip) ?? [];
    expect(fromStore.filter((n) => WRITERS.includes(n))).toEqual([]);
  });

  it("ingen fil utenfor mappen importerer en enkeltfil i security-events: kun barrelen (index.ts) er inngangen", () => {
    const offenders: string[] = [];
    for (const file of allSourceFiles()) {
      if (file.startsWith(PLANE_DIR + sep)) continue;
      for (const r of importRecords(parseTs(file))) {
        if (!r.spec.startsWith(".")) {
          if (/security-events\/(?!index\.ts)[a-z-]+\.ts/.test(r.spec)) offenders.push(`${file.slice(ROOT.length + 1)} -> ${r.spec}`);
          continue;
        }
        const target = resolve(dirname(file), r.spec);
        if (target.startsWith(PLANE_DIR + sep) && basename(target) !== BARREL) offenders.push(`${file.slice(ROOT.length + 1)} -> ${r.spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // `modules/system` er TESTHARNESSEN (SYS-INT), ikke produksjonskode: `check:containment` sørger for at produksjonsflaten (compose, Dockerfiler, appenes kilde) ikke refererer den, og ingen app eller modul importerer den. To av filene
  // laster en kjøretidsfil fra en FAST repo-sti med dynamisk `import()` (evidensopptakerens mønstre og `service-env.mjs`, som ikke har typedeklarasjon). Unntaket er festet til EKSAKT disse to filene og formen, og listen sammenlignes
  // som lik (ikke «inneholder»): en ny beregnet import i en annen fil, eller en ekstra i disse to, gir et treff utenfor listen og feiler vakten.
  const HARNESS_COMPUTED_DYNAMIC_IMPORTS = ["modules/system/src/log-scanner.ts -> dynamic", "modules/system/src/profile.ts -> dynamic"];

  it("NF-4 (GN09): ingen kildefil under `<pakke>/src` i apps, modules, packages og ops har en dynamisk `import()` eller `require()` med en IKKE-literal spesifikator (en beregnet sti kan ikke leses av vakten); eneste unntak er de to festede testharness-filene under `modules/system`", () => {
    const offenders: string[] = [];
    for (const file of allSourceFiles()) {
      let records;
      try {
        records = importRecords(parseTs(file));
      } catch {
        continue;
      }
      for (const r of records) if ((r.form === "dynamic" || r.form === "require") && r.spec === "<dynamic>") offenders.push(`${file.slice(ROOT.length + 1)} -> ${r.form}`);
    }
    expect(offenders).toEqual(HARNESS_COMPUTED_DYNAMIC_IMPORTS);
  });

  it("NF-4 kontroll: importfinneren ser en beregnet dynamisk import og en beregnet require som `<dynamic>`, og en literal som sin sti", () => {
    const form = (code: string): string[] => importRecords(parseSnippet(code)).map((r) => `${r.form}:${r.spec}`);
    expect(form('void import(["@jarvis/core/src/security-events", "alerts.ts"].join("/"));')).toEqual(["dynamic:<dynamic>"]);
    expect(form("const name = 'x'; void import(name);")).toEqual(["dynamic:<dynamic>"]);
    expect(form("const m = require(name); void m;")).toEqual(["require:<dynamic>"]);
    expect(form('void import("./lazy.ts");')).toEqual(["dynamic:./lazy.ts"]);
  });

  // Samme testharness-unntak som over: forhåndslasteren (`sys-preload.mjs`) kaller `syncBuiltinESMExports` slik at innebygde moduler den har byttet ut også gjelder ESM-importer. Festet til EKSAKT den ene filen og spesifikatoren
  // (sammenlignet som lik liste): en ny bruk av `node:module`/`module` andre steder, eller i denne filen med en annen form, gir et treff utenfor listen og feiler vakten.
  const HARNESS_NODE_MODULE_IMPORTS = ["modules/system/src/preload/sys-preload.mjs -> node:module"];

  it("NF-13 (GR11): ingen kildefil under `<pakke>/src` importerer `node:module` eller `module` (`createRequire` gir en `require` som vakten ikke ser); eneste unntak er forhåndslasteren til testharnessen under `modules/system`, og finneren ser begge formene", () => {
    const NODE_MODULE_SPEC = /^(?:node:)?module$/;
    const offenders: string[] = [];
    for (const file of allSourceFiles()) {
      let records;
      try {
        records = importRecords(parseTs(file));
      } catch {
        continue;
      }
      for (const r of records) if (NODE_MODULE_SPEC.test(r.spec)) offenders.push(`${file.slice(ROOT.length + 1)} -> ${r.spec}`);
    }
    expect(offenders).toEqual(HARNESS_NODE_MODULE_IMPORTS);
    const specs = (code: string): string[] => importRecords(parseSnippet(code)).map((r) => r.spec).filter((s) => NODE_MODULE_SPEC.test(s));
    expect(specs("import { createRequire } from 'node:module'; void createRequire;")).toEqual(["node:module"]);
    expect(specs("import { createRequire } from 'module'; void createRequire;")).toEqual(["module"]);
    expect(specs("import { x } from './module.ts'; import y from 'modules'; void [x, y];")).toEqual([]);
  });

  it("barrelen (security-events/index.ts) og kjernepakkens inngang eksporterer INGEN skrivefunksjon (kjøretidskontroll, ikke bare tekst)", async () => {
    const barrel = (await import("../src/security-events/index.ts")) as Record<string, unknown>;
    const core = (await import("../src/index.ts")) as Record<string, unknown>;
    expect(WRITERS.length).toBeGreaterThan(0);
    for (const name of WRITERS) {
      expect(name in barrel, `barrel: ${name}`).toBe(false);
      expect(name in core, `core: ${name}`).toBe(false);
    }
    // og de trygge navnene er der (kontroll at importen ikke var tom)
    for (const name of ["SecurityEventRecorder", "evaluateSecurityRules", "getSecurityAlert", "listSecurityAlerts", "loadSecurityEventById"]) expect(typeof barrel[name], name).toBe("function");
  });

  it("NF-4 (GN18): ingen VERDI i barrelen eller kjernepakkens inngang (eksporten selv, dens egenskaper og deres egenskaper) er identisk med en rå skrivefunksjon: et objekt som bærer skriverne under et annet navn felles også", async () => {
    const raw = { ...(await import("../src/security-events/alerts.ts")), ...(await import("../src/security-events/store.ts")) } as Record<string, unknown>;
    const writers = new Map<unknown, string>();
    for (const name of WRITERS) {
      expect(typeof raw[name], `rå skriver ${name}`).toBe("function");
      writers.set(raw[name], name);
    }
    expect(writers.size, "hver skriver er en egen funksjon").toBe(WRITERS.length);
    const barrel = (await import("../src/security-events/index.ts")) as object;
    const core = (await import("../src/index.ts")) as object;
    expect(leaksOf(barrel, writers), "barrel").toEqual([]);
    expect(leaksOf(core, writers), "core").toEqual([]);
  });

  it("NF-4 kontroll: identitetskontrollen finner en skriver direkte, bak et objekt (to nivåer), i et statisk felt, i en liste og under et symbol, og leser ikke for dypt eller andre funksjoner", () => {
    const w = (): number => 1;
    const other = (): number => 2;
    const writers = new Map<unknown, string>([[w, "w"]]);
    expect(leaksOf({ plain: w }, writers)).toEqual(["plain === w"]);
    expect(leaksOf({ obj: { inner: w } }, writers)).toEqual(["obj.inner === w"]);
    expect(leaksOf({ obj: { a: { b: w } } }, writers)).toEqual(["obj.a.b === w"]);
    expect(leaksOf({ obj: { a: { b: { c: w } } } }, writers), "tre nivåer under eksporten er utenfor rekkevidde (kjent grense)").toEqual([]);
    class Holder {
      static leak = w;
    }
    expect(leaksOf({ Holder }, writers)).toEqual(["Holder.leak === w"]);
    expect(leaksOf({ arr: [other, w] }, writers)).toEqual(["arr.1 === w"]);
    expect(leaksOf({ sym: { [Symbol("s")]: w } }, writers)).toHaveLength(1);
    expect(leaksOf({ other, nested: { other } }, writers)).toEqual([]);
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    cyclic["w"] = w;
    expect(leaksOf({ cyclic }, writers)).toEqual(["cyclic.w === w"]);
    const throwing = { ok: other } as Record<string, unknown>;
    Object.defineProperty(throwing, "boom", { enumerable: true, get: () => { throw new Error("getter"); } });
    expect(leaksOf({ throwing }, writers)).toEqual([]);
    // et objekt som nås både direkte og dypere leses på det grunneste nivået (ikke hoppet over fordi det først ble sett dypt)
    const shared = { inner: { deep: w } };
    expect(leaksOf({ a: { b: shared }, shared }, writers).sort()).toEqual(["shared.inner.deep === w"]);
  });

  it("NF-4 (GN09): `@jarvis/core` eksporterer kun `.` og `./testing` (en dypsti til de rå skriverne via pakkenavnet løser seg ikke), og ingen kildefil importerer en dypsti", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "modules/core/package.json"), "utf8")) as { exports?: Record<string, unknown> };
    expect(Object.keys(pkg.exports ?? {}).sort()).toEqual([".", "./testing"]);
    const deep: string[] = [];
    for (const file of allSourceFiles()) {
      let records;
      try {
        records = importRecords(parseTs(file));
      } catch {
        continue;
      }
      for (const r of records) if (/^@jarvis\/core\/(?!testing$)/.test(r.spec)) deep.push(`${file.slice(ROOT.length + 1)} -> ${r.spec}`);
    }
    expect(deep).toEqual([]);
  });

  it("kjernepakkens inngang re-eksporterer security-events kun via barrelen", () => {
    const records = importRecords(parseTs(join(ROOT, "modules/core/src/index.ts"))).filter((r) => r.spec.includes("security-events"));
    expect(records.map((r) => `${r.form}:${r.spec}:${r.bindings.join(",")}`)).toEqual(["export-from:./security-events/index.ts:*"]);
  });

  it("kontroll: skrivefinneren på funksjonsnivå fanger en skriving via en hjelper (ikke bare direkte)", () => {
    const sf = parseSnippet(
      [
        "export async function viaHelper(c: unknown) { return doWrite(c); }",
        "async function doWrite(c: any) { return c.query(`UPDATE public.security_alerts SET severity = 'low' WHERE tenant_id = $1`); }",
        "export async function reader(c: any) { return c.query('SELECT 1 FROM security_alerts'); }"
      ].join("\n")
    );
    const writers = new Set<string>();
    for (const e of stringExprs(sf)) if (sqlWrites(normalizeSql(e.text)).length > 0) writers.add(e.fn);
    const graph = callGraph(sf);
    for (const [fn, called] of graph) if ([...called].some((c) => writers.has(c))) writers.add(fn);
    expect(exportedFunctionNames(sf).filter((n) => writers.has(n))).toEqual(["viaHelper"]);
  });
});

describe("6 (NF-10): kallsted-vakt for recorderen - kun oppstartskoblingen lager en SecurityEventRecorder, og den gir ingen autoritet", () => {
  const STARTUP = "apps/api/src/mc-security-events.ts";
  const RECORDER = "modules/core/src/security-events/recorder.ts";
  const sites = (code: string): string[] => recorderConstructionSites(parseSnippet(code));

  it("ingen kildefil utenfor recorder.ts og oppstartskoblingen lager en recorder (new, fabrikk, subklasse) eller setter `triageAuthority`: en annen modul med en pool kunne ellers lage en allow-all-autoritet", () => {
    const offenders: string[] = [];
    for (const file of allSourceFiles()) {
      const rel = file.slice(ROOT.length + 1);
      if (rel === RECORDER || rel === STARTUP) continue;
      let sf;
      try {
        sf = parseTs(file);
      } catch {
        continue;
      }
      for (const site of recorderConstructionSites(sf)) offenders.push(`${rel}:${site}`);
    }
    expect(offenders, "kun apps/api/src/mc-security-events.ts (oppstarten) og recorder.ts (fabrikken) lager en recorder").toEqual([]);
  });

  it("oppstartskoblingen lager NØYAKTIG én recorder og gir ingen `triageAuthority`: standard nekter alt til hook-pakken kobler en ekte autoritet (da må denne testen endres bevisst, i samme endring som kobler eierbeviset)", () => {
    const found = recorderConstructionSites(parseTs(join(ROOT, STARTUP)));
    expect(found.filter((s) => s.startsWith("new@"))).toHaveLength(1);
    expect(found.filter((s) => s.startsWith("triageAuthority"))).toEqual([]);
    expect(found.filter((s) => s.startsWith("factory@") || s.startsWith("extends@"))).toEqual([]);
  });

  it("recorder.ts: standard-autoriteten er DENY_ALL (`options.triageAuthority ?? DENY_ALL...`), og klassen lages kun av fabrikken i filen", () => {
    const found = recorderConstructionSites(parseTs(join(ROOT, RECORDER)));
    expect(found.filter((s) => s.startsWith("new@"))).toHaveLength(1);
    expect(found.filter((s) => s.startsWith("extends@") || s.startsWith("triageAuthority"))).toEqual([]);
    expect(readFileSync(join(ROOT, RECORDER), "utf8")).toMatch(/this\.authority = options\.triageAuthority \?\? DENY_ALL_SECURITY_ALERT_TRIAGE_AUTHORITY;/);
  });

  it("kontroll: finneren fanger `new` (direkte, via importalias og via namespace), fabrikken, en subklasse og `triageAuthority` som egenskap (kortform, streng, beregnet streng) og som oppslag, og lar urelaterte former være i fred", () => {
    expect(sites('import { SecurityEventRecorder } from "@jarvis/core"; const r = new SecurityEventRecorder({ pool });')).toEqual(["new@1"]);
    expect(sites('import { SecurityEventRecorder as R } from "@jarvis/core"; const r = new R({ pool });')).toEqual(["new@1"]);
    expect(sites('import * as core from "@jarvis/core"; const r = new core.SecurityEventRecorder({ pool }); const s = new core["SecurityEventRecorder"]({ pool });')).toEqual(["new@1", "new@1"]);
    expect(sites('import { createSecurityEventRecorder } from "@jarvis/core"; const r = createSecurityEventRecorder({ enabled: true, pool });')).toEqual(["factory@1"]);
    expect(sites('import { createSecurityEventRecorder as make } from "@jarvis/core"; const r = make({ enabled: true, pool });')).toEqual(["factory@1"]);
    expect(sites('import { SecurityEventRecorder } from "@jarvis/core"; class Mine extends SecurityEventRecorder {}')).toEqual(["extends@1"]);
    expect(sites("const o = { pool, triageAuthority: allowAll };")).toEqual(["triageAuthority@1"]);
    expect(sites("const o = { pool, triageAuthority };")).toEqual(["triageAuthority@1"]);
    expect(sites('const o = { pool, "triageAuthority": a, ["triageAuthority"]: b };')).toEqual(["triageAuthority@1", "triageAuthority@1"]);
    expect(sites('const o: any = {}; o["triageAuthority"] = a;')).toEqual(["triageAuthority[]@1"]);
    expect(sites("const m = new Map(); const r = new Recorder(); interface Opts { triageAuthority?: unknown } type T = { triageAuthority: string }; const f = () => triageAuthorityName;")).toEqual([]);
    expect(sites('import { SomethingElse } from "@jarvis/core"; const r = new SomethingElse({ pool });')).toEqual([]);
  });

  it("NF-13 (GR12, GR13, GR16, GR17): ingen kildefil utenfor recorder.ts og oppstartskoblingen NEVNER recorder-klassen eller fabrikken i noen posisjon (importspesifikator, re-eksport med alias, `Reflect.construct`, mixin, destrukturert dynamisk import, strengnøkkel): `new` er bare én av måtene å lage en recorder på", () => {
    const offenders: string[] = [];
    for (const file of allSourceFiles()) {
      const rel = file.slice(ROOT.length + 1);
      if (rel === RECORDER || rel === STARTUP) continue;
      let sf;
      try {
        sf = parseTs(file);
      } catch {
        continue;
      }
      for (const site of recorderReferenceSites(sf)) offenders.push(`${rel}:${site}`);
    }
    expect(offenders, "kun recorder.ts og apps/api/src/mc-security-events.ts nevner recorder-klassen og fabrikken").toEqual([]);
  });

  it("oppstartskoblingen nevner recorder-klassen NØYAKTIG to ganger: importen og den ene `new` (en tredje referanse, som en mixin, en destrukturert dynamisk import eller `Reflect.construct`, feller testen og må føres hit bevisst), og aldri fabrikken", () => {
    const refs = recorderReferenceSites(parseTs(join(ROOT, STARTUP))).map((s) => s.slice(0, s.lastIndexOf("@")));
    expect(refs).toEqual(["import:SecurityEventRecorder", "new:SecurityEventRecorder"]);
  });

  it("NF-13 kontroll: referansefinneren fanger GR12 (`Reflect.construct` på en namespace-egenskap), GR13 (destrukturert dynamisk import), GR16 (re-eksport av fabrikken med alias), GR17 (mixin), en strengnøkkel og en typereferanse, og lar urelaterte navn og kommentarer være i fred", () => {
    const refs = (code: string): string[] => recorderReferenceSites(parseSnippet(code)).map((s) => s.slice(0, s.lastIndexOf("@")));
    expect(refs('import * as core from "@jarvis/core"; const r = Reflect.construct(core.SecurityEventRecorder, [{ pool }]);')).toEqual(["ref:SecurityEventRecorder"]);
    expect(refs('const { SecurityEventRecorder: R } = await import("@jarvis/core"); const r = new R({ pool });')).toEqual(["ref:SecurityEventRecorder"]);
    expect(refs('export { createSecurityEventRecorder as make } from "@jarvis/core";')).toEqual(["export:createSecurityEventRecorder"]);
    expect(refs('import { SecurityEventRecorder } from "@jarvis/core"; const mix = (B: new (x: unknown) => unknown) => class extends B {}; const S = mix(SecurityEventRecorder as never);')).toEqual(["import:SecurityEventRecorder", "ref:SecurityEventRecorder"]);
    expect(refs('import { SecurityEventRecorder } from "@jarvis/core"; const r = new SecurityEventRecorder({ pool }); const t: SecurityEventRecorder | null = null; void [r, t];')).toEqual(["import:SecurityEventRecorder", "new:SecurityEventRecorder", "ref:SecurityEventRecorder"]);
    expect(refs('const c: any = core; const r = new c["SecurityEventRecorder"]({ pool });')).toEqual(["string:SecurityEventRecorder"]);
    expect(refs('import { NoopSecurityEventRecorder, type SecurityEventRecorderPort } from "@jarvis/core"; const n = new NoopSecurityEventRecorder(); const p: SecurityEventRecorderPort = n; // SecurityEventRecorder i en kommentar\nvoid p;')).toEqual([]);
  });
});

/** PINNET (NF-13): nøyaktig de VERDIENE hver fil i security-events eksporterer (funksjoner, klasser, konstanter, re-eksporter; ikke typer). En ny eksportert verdi i en fil som barrelen re-eksporterer med `export *` (`recorder.ts`, `channel.ts` ...) blir en del av kjernepakkens flate: den må føres hit bevisst. */
const PINNED_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  "alert-sink.ts": [],
  "alerts.ts": [
    "SecurityAlertTransitionError", "abandonStaleSecurityAlerts", "acknowledgeSecurityAlert", "claimSecurityAlertDelivery", "countRecentlyNotifiedSecurityAlerts", "deferSecurityAlertDelivery", "findSecurityAlertsByDedupeKeys", "getSecurityAlert",
    "listDeliverableSecurityAlerts", "listSecurityAlerts", "listStalledSecurityAlerts", "markSecurityAlertNotified", "markSecurityAlertNotifyFailed", "resolveSecurityAlert", "storedAlertScope", "toSecurityAlert", "upsertSecurityAlert"
  ],
  "channel.ts": [
    "CHANNEL_FAILURE_CODES", "ChainedAlertChannelConfigSource", "EnvAlertChannelConfigSource", "INDEPENDENT_CHANNEL_KINDS", "IndependentAlertMessageError", "IndependentChannelAlertSink", "ProviderIndependentAlertChannel", "RedactedValue", "SECURITY_ALERT_CHANNEL_ENV",
    "SecretProviderAlertChannelConfigSource", "independentAlertRef", "parseChannelConfig", "renderIndependentAlertText", "runChannelSelfTest"
  ],
  "delivery.ts": [
    "DEFAULT_SECURITY_DELIVERY_CONFIG", "DEFERRAL_CODE", "SECURITY_DELIVERY_MAX_ATTEMPTS", "SecurityDeliveryConfigError", "deliveryIntents", "resolveSecurityDeliveryConfig", "securityAlertNeverAbandoned", "securityDeliveryBackoffMinutes", "securityDeliveryRank"
  ],
  "flood.ts": ["DEFAULT_SECURITY_FLOOD_CONFIG", "SecurityFloodConfigError", "decideSecurityFlood", "resolveSecurityFloodConfig", "securityFloodHardCap", "securityFloodHighCap", "securityFloodMarkerId"],
  "index.ts": [
    "*:./alert-sink.ts", "*:./channel.ts", "*:./delivery.ts", "*:./flood.ts", "*:./rate-limit.ts", "*:./recorder.ts", "*:./rules.ts", "*:./triage.ts", "SecurityAlertTransitionError", "SecurityEventRejectedError", "SecurityEventStoreError", "asSecurityStoreError", "assertNoSecrets",
    "assertNoSecretsInComposedKey", "findSecurityAlertsByDedupeKeys", "getSecurityAlert", "listDeliverableSecurityAlerts", "listSecurityAlerts", "listStalledSecurityAlerts", "loadRecentSecurityEventActions", "loadSecurityEventById", "loadSecurityEventCorrelation",
    "loadSecurityEventWindow", "loadUnknownActionEvents", "sameSecurityEventContent", "storedAlertScope", "toSecurityAlert"
  ],
  "rate-limit.ts": [
    "DEFAULT_SECURITY_RATE_LIMIT_POLICY", "DENY_SIGNAL_RISK", "SecurityRateLimitConfigError", "SecurityRateLimitInputError", "SecurityRateLimiter", "denySignalToSecurityEvent", "monotonicNowMs", "resolveSecurityRateLimitPolicy", "securityRateLimitKey"
  ],
  "recorder.ts": ["NoopSecurityEventRecorder", "SECURITY_EVENT_MAX_AGE_MS", "SecurityEventRecorder", "SecurityEventsDisabledError", "createSecurityEventRecorder"],
  "rules.ts": [
    "DEFAULT_SECURITY_RULE_CONFIG", "SECURITY_RULES", "SECURITY_RULE_EFFECTIVE_SKEW_MS", "SECURITY_RULE_FUTURE_SKEW_MS", "SECURITY_RULE_MAX_EVENTS", "SECURITY_ZERO_EVENT_ID", "SecurityRuleConfigError", "evaluateSecurityRules", "resolveSecurityRuleConfig", "securityScopeKey"
  ],
  "store.ts": [
    "SecurityEventRejectedError", "SecurityEventStoreError", "asSecurityStoreError", "assertNoSecrets", "assertNoSecretsInComposedKey", "insertSecurityEvent", "loadRecentSecurityEventActions", "loadSecurityEventById", "loadSecurityEventCorrelation", "loadSecurityEventWindow",
    "loadUnknownActionEvents", "sameSecurityEventContent"
  ],
  "triage.ts": ["DENY_ALL_SECURITY_ALERT_TRIAGE_AUTHORITY"]
};

describe("7 (NF-13): eksportlisten per fil er pinnet (en ny eksportert verdi, i hvilken som helst form, feller testen)", () => {
  it("hver fil i security-events eksporterer nøyaktig de pinnede verdiene (en bundet kopi, en innpakning, et dypt objekt eller en getter med en skriver ville endret listen; GR01, GR02, GR03, GR04b, GR05)", () => {
    expect(Object.keys(PINNED_EXPORTS).sort()).toEqual(sourceFiles());
    for (const file of sourceFiles()) expect(exportedValueNames(parseTs(join(PLANE_DIR, file))), `${file}: eksporterte verdier`).toEqual([...(PINNED_EXPORTS[file] as readonly string[])].sort());
  });

  it("ingen pinnet eksport er en rå skrivefunksjon utenfor alerts.ts og store.ts (kun de to filene som definerer dem, og aldri barrelen eller recorder.ts)", () => {
    for (const file of sourceFiles().filter((f) => f !== "alerts.ts" && f !== "store.ts")) expect((PINNED_EXPORTS[file] as readonly string[]).filter((n) => WRITERS.includes(n)), `${file} eksporterer en skriver`).toEqual([]);
  });

  it("NF-13 kontroll: eksportfinneren ser funksjon, klasse, variabler (også destrukturert), enum, namespace, eksportliste med alias, default, `export * as` og `export *`, og hopper over typer og ikke-eksporterte navn", () => {
    const names = (code: string): string[] => exportedValueNames(parseSnippet(code));
    expect(names("export function f() {} export async function g() {} export class C {} export enum E { A } export namespace N { export const x = 1; }")).toEqual(["C", "E", "N", "f", "g"]);
    expect(names("export const a = 1, b = 2; export let c = 3; export const { d, e: ee } = obj; export const [h, , i] = arr;")).toEqual(["a", "b", "c", "d", "ee", "h", "i"]);
    expect(names("const w = 1; const z = 2; export { w, z as y };")).toEqual(["w", "y"]);
    expect(names('export { insertSecurityEvent as leakedAlias } from "./store.ts"; export * from "./x.ts"; export * as ns from "./y.ts";')).toEqual(["*:./x.ts", "leakedAlias", "ns"]);
    expect(names("export default function () {} ")).toEqual(["default"]);
    expect(names("const v = 1; export default v;")).toEqual(["default"]);
    expect(names("export const leakedBind = insertSecurityEvent.bind(undefined); export const leakedWrap = () => insertSecurityEvent();")).toEqual(["leakedBind", "leakedWrap"]);
    expect(names("export interface I { a: string } export type T = number; export type { U } from './u.ts'; export { type V } from './v.ts'; const hidden = 1; function inner() {} void [hidden, inner];")).toEqual([]);
  });
});

describe("5: ingen nettverk, filsystem eller prosess i kjernen (kanalen er en port; leverandørkallet ligger utenfor)", () => {
  it("ingen fil har fetch, HTTP, socket, filsystem, underprosess eller process.env (AST), og importene nevner ingen av dem", () => {
    for (const file of sourceFiles()) {
      const names = new Set(tokenNames(parseTs(join(PLANE_DIR, file))));
      for (const t of ["fetch", "guardedFetch", "XMLHttpRequest", "WebSocket", "require", "spawn", "exec", "execFile", "execSync", "readFile", "readFileSync", "writeFile", "writeFileSync", "process.env", '"child_process"', '"node:fs"']) {
        expect(names.has(t), `${file}: ${t}`).toBe(false);
      }
      for (const spec of Object.keys(importsBySpecifier(parseTs(join(PLANE_DIR, file))))) expect(/^(?:node:)?(fs|net|http|https|child_process|dns|worker_threads|tls|dgram|vm)$/.test(spec), `${file}: ${spec}`).toBe(false);
    }
  });
});
