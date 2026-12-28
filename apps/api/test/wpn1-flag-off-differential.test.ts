import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spokenJobNote } from "../src/tool-turn-route.ts";
import { runScenario, type ChannelName, type Observation } from "./support/n1-engine-harness.ts";
import { SCENARIOS } from "./support/n1-scenarios.ts";

/**
 * WP-N1 (K5/K7a): FLAGG AV ER IDENTISK MED MAIN - differensialtest av samtalemotoren, begge flater (web og tale).
 *
 * Hvert scenario (historikk x spørsmål, hurtigbane, råd, ruteoverstyring, feilbaner, minnevarianter ...) kjøres gjennom `ConversationEngine` med falske modeller, og ALT som kan observeres utenfra sammenlignes med en
 * BASELINE generert fra en REN kopi av `origin/main`: hvert modellkall (sensitivitet, leverandørpreferanse, modell, meldinger, verktøy), hver lagrede rad (rolle, innhold og ANTALL argumenter til `messages.save` - main kaller
 * alltid med tre), kall til `markRestricted` (main har ingen), svaret og strømmede tokens, rådets sensitivitet, bakgrunnsjobbens skyflagg, minneuttrekkets siste turer og loggede hendelser. Historikkene bærer også
 * `restricted: true`-merker på nøytral tekst (slik en tidligere periode med flagget PÅ kunne etterlatt dem): med flagget AV skal de være HELT usynlige.
 *
 * Fixturen (`fixtures/wpn1-main-engine-baseline.json`) er generert slik (kun ved bevisst regenerering mot en ny main - scenariosettet er KILDEN, legg nye scenarier i `support/n1-scenarios.ts`):
 *   1. `git archive origin/main | tar -x -C <ny katalog>`; lenk rot-`node_modules` til dette treets, og kopier hver pakkes `node_modules` med `cp -a` (relative lenker, så `@jarvis/*` peker på kopiens egne kilder),
 *   2. kopier `apps/api/test/support/n1-engine-harness.ts` og `n1-scenarios.ts` UENDRET inn i kopien (de bruker kun API-er som finnes på main),
 *   3. kjør en engangs-test i kopien som kaller `runScenario(s, "web")` og `runScenario(s, "voice")` for hvert `SCENARIOS`-element og skriver `{ baseline, baseline_sha, scenarios: [{ id, web, voice }] }`.
 * Baseline er festet til main-commit i `baseline_sha`. En LEGITIM atferdsendring i motoren fra en senere WP gjør testen rød til fixturen regenereres etter punktene over - den skal aldri «oppdateres blindt»: diffen under viser nøyaktig hva som endret seg.
 */
interface Baseline { baseline: string; baseline_sha: string; scenarios: Array<{ id: string; web: Observation; voice: Observation }> }
const baseline = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/wpn1-main-engine-baseline.json", import.meta.url)), "utf8")) as Baseline;
const byId = new Map(baseline.scenarios.map((s) => [s.id, s]));
const CHANNELS: ChannelName[] = ["web", "voice"];

/** WP-SECFIX30 (bevisst, uten flagg): en skrevet melding med innlimt innhold starter ubetrodd, så svaret på web lagres MERKET (fjerde argument), som på tale. Alt annet er byte-identisk med main. */
const PASTED_REPLIES: readonly string[] = ["misc.long_pasted"];

/**
 * Forventningen = main-fixturen, med EN bevisst, avgrenset forskjell (WP-SECFIX5, P1/P10): en TALT tur er tainted fra første stund (tale er ubetrodd inndata), så hvert assistentsvar på tale lagres nå MERKET - `messages.save` får et fjerde
 * argument (taint-opsjonen), og assistentradens `argc` er 4 i stedet for 3. Alt annet på tale (modellkall, innhold, svar, logger, minne, jobber, råd, rekkefølge) og ALT på web er byte-identisk med main. Fixturen (generert fra en REN main) røres ikke:
 * forskjellen legges på forventningen her, kun for assistentrader på tale, og `secfix5-provenance-flow.test.ts` beviser at raden faktisk bærer `input:voice`.
 */
/**
 * WP-SECFIX5 fiksrunde, tre flere bevisste regelforskjeller (kun de navngitte scenariene; alt annet er fortsatt byte-identisk):
 *  1. `status`/«hva er galt med deg» gjengir verktøyoutput, så svaret lagres MERKET på begge flater (fjerde argument).
 *  2. En TALT bakgrunnsbestilling kjører alltid lokalt: svaret får tale-merknaden, jobben får aldri sky-flagget, og lokal-loggen skrives.
 *  3. Talt tekst med bestillingen MIDT i setningen hurtigrutes ikke (`SPOKEN_MID_SENTENCE`: modelltur, egen sjekk i testen).
 */
/**
 * PCFIX2 (bevisst, avgrenset): i en SECRET_RESTRICTED-tur der den lokale modellen feiler, kaster motoren ikke lenger (500 hos kalleren), men lagrer og returnerer det tydelige norske svaret. Kun disse tre observasjonene; utover den ekstra
 * assistentraden er de identiske med main (modellkall, merking, logger, minne, jobber).
 */
const LOCAL_FAILURE_REPLIES: readonly string[] = ["error.local_bad_request.finance/voice", "error.two_failures/web", "error.two_failures/voice"];
const NO_LOCAL_REPLY = "Dette kan bare besvares av en lokal modell, og ingen kunne ta denne forespørselen. Sett opp en lokal modell, eller prøv igjen om litt uten å velge en bestemt modell.";
const DIAGNOSIS_REPLIES: readonly string[] = ["fast.status", "fast.selfdiag"];
const SPOKEN_MID_SENTENCE: readonly string[] = ["fast.delegate.override"];
/** WP-SECFIX13 (D-378): en bakgrunnsbestilling som er låst til SECRET_RESTRICTED gir en begrenset jobb (og levering) også uten begrenset-vakten, så `restricted` sendes med. */
const RESTRICTED_JOBS: readonly string[] = ["fast.delegate.finance"];
const LOCAL_LOG = "d449_fast_delegate_local";
/**
 * WP-SECFIX16 (bevisst, uten flagg): svaret bærer nivået videre i historikken (`turnRestricted` i en SECRET_RESTRICTED-tur eller når den sendte historikken har en begrenset rad, `connectorData` etter et verktøykall eller en
 * hurtigrapport med eierens data), så `messages.save` får et fjerde argument. Kun disse web-scenariene (tale er allerede merket); modellkall, innhold, svar, logger, minne, jobber og råd er byte-identiske med main.
 *
 * WP-SECFIX21 (bevisst, uten flagg): turens brukerrad lagres «ikke ferdig avgjort», så `messages.save` får et fjerde argument for brukerraden i hvert scenario på begge flater: NØYAKTIG `{ turnPending: true }`. Alt annet er uendret.
 */
const LEVELLED_REPLIES: readonly string[] = [
  "empty.finance", "clean.finance", "fin_recent.finance", "fin_recent.memory", "fin_recent.plain", "fin_recent.follow", "fin_old.finance", "fin_tail.finance", "fin_tail.memory", "fin_tail.plain", "fin_tail.follow",
  "health_recent.finance", "health_recent.memory", "health_recent.plain", "health_recent.follow", "secret_recent.finance", "secret_recent.memory", "secret_recent.plain", "secret_recent.follow",
  "restricted_neutral_recent.finance", "restricted_neutral_old.finance", "business.finance", "pr_then_clean.finance", "fast.slo", "fast.cost", "fast.value", "fast.cost.after_fin", "fast.value.after_restricted", "fast.delegate.finance",
  "council.explicit.finance", "council.unconfigured.finance", "error.cloud_timeout.variant", "error.local_bad_request.finance", "error.two_failures", "daycap.github.fin", "route_off.github", "memory.health_space.github",
  "memory.special.github", "roundcalls.github", "roundcalls.memory_local",
  // En begrenset rad i den sendte historikken arves av svaret.
  "restricted_neutral_recent.github", "restricted_neutral_recent.email", "restricted_neutral_recent.memory", "restricted_neutral_recent.plain", "restricted_neutral_recent.follow",
  "restricted_neutral_old.github", "restricted_neutral_old.email", "restricted_neutral_old.memory", "restricted_neutral_old.plain", "restricted_neutral_old.follow",
  "error.budget.restricted_prior", "error.cloud_timeout.variant.restricted", "memory.personal.after_restricted",
  // Hurtigrapport med tjenestedata.
  "fast.evolution"
];
/** WP-SECFIX16 (bevisst, uten flagg): i en begrenset tur merkes også brukerraden `turn_restricted` (begge flater, samme scenarier). Merkingen er ikke med i `events`. */
const TURN_MARKED: readonly string[] = [
  "empty.finance", "clean.finance", "fin_recent.finance", "fin_recent.memory", "fin_recent.plain", "fin_recent.follow", "fin_old.finance", "fin_tail.finance", "fin_tail.memory", "fin_tail.plain", "fin_tail.follow",
  "health_recent.finance", "health_recent.memory", "health_recent.plain", "health_recent.follow", "secret_recent.finance", "secret_recent.memory", "secret_recent.plain", "secret_recent.follow",
  "restricted_neutral_recent.finance", "restricted_neutral_old.finance", "business.finance", "pr_then_clean.finance", "fast.status", "fast.selfdiag", "fast.slo", "fast.cost", "fast.value", "fast.cost.after_fin",
  "fast.value.after_restricted", "fast.delegate.finance", "council.explicit.finance", "council.unconfigured.finance", "error.cloud_timeout.variant", "error.local_bad_request.finance", "error.two_failures",
  "daycap.github.fin", "route_off.github", "memory.health_space.github", "memory.special.github"
];

const spokenLocalJob = (main: Observation): Observation => {
  if (main.delegate.length === 0 || !("routed" in main.result) || main.result.routed !== "fast") return main;
  const reply = `${main.result.reply}${spokenJobNote()}`;
  const withNote = <T extends { role: string; content: string }>(rows: T[]): T[] => rows.map((row) => (row.role === "assistant" && row.content === (main.result as { reply: string }).reply ? { ...row, content: reply } : row));
  return {
    ...main,
    result: { ...main.result, reply },
    saved: withNote(main.saved),
    rows_after: withNote(main.rows_after),
    delegate: main.delegate.map((job) => ({ ...job, cloud_allowed: false })),
    logs: main.logs.includes(LOCAL_LOG) ? main.logs : [...main.logs, LOCAL_LOG]
  };
};

const localFailureReply = (main: Observation): Observation => {
  const row = { role: "assistant" as const, content: NO_LOCAL_REPLY };
  return {
    ...main,
    result: { reply: NO_LOCAL_REPLY, routed: "blocked" },
    saved: [...main.saved, { ...row, argc: 3, restricted: false }],
    events: [...main.events, "save:assistant"],
    rows_after: [...main.rows_after, row]
  };
};

/**
 * SYSFIX1 (bevisst, uten flagg): «list …» er en listeforespørsel og bestiller ikke lenger en bakgrunnsjobb, så disse scenariene i `n1-scenarios` sier «hent …». Fixturen (main) er urørt; kun eierens egne ord byttes i forventningen.
 */
const REWORDED_ORDERS: readonly string[] = ["fast.delegate.github", "fast.delegate.after_fin", "fast.delegate.after_restricted", "fast.delegate.override"];
const reworded = (main: Observation): Observation => JSON.parse(JSON.stringify(main).replace(/list åpne PR-er (på tsworkflow|i bakgrunnen)/g, "hent åpne PR-er $1")) as Observation;

const expectedFor = (id: string, channel: ChannelName): Observation => {
  const recorded = REWORDED_ORDERS.includes(id) ? reworded(byId.get(id)![channel]) : byId.get(id)![channel];
  const main = LOCAL_FAILURE_REPLIES.includes(`${id}/${channel}`) ? localFailureReply(recorded) : recorded;
  const spoken = channel === "voice" ? spokenLocalJob(main) : main;
  const jobs = RESTRICTED_JOBS.includes(id) ? { ...spoken, delegate: spoken.delegate.map((job) => ({ ...job, restricted: true as const })) } : spoken;
  const marked = channel === "voice" || DIAGNOSIS_REPLIES.includes(id) || LEVELLED_REPLIES.includes(id) || PASTED_REPLIES.includes(id);
  const levelled = marked ? { ...jobs, saved: jobs.saved.map((row) => (row.role === "assistant" ? { ...row, argc: 4 } : row)) } : jobs;
  // WP-SECFIX21 (uten flagg, bevisst): turens brukerrad lagres uferdig (fjerde argument, ingen andre opsjoner) og frigjøres etter turen; alt annet er uendret.
  const pending = { ...levelled, saved: levelled.saved.map((row) => (row.role === "user" ? { ...row, argc: 4, user_options: { turnPending: true } } : row)) };
  return TURN_MARKED.includes(id) ? { ...pending, turn_marks: 1 } : pending;
};

afterEach(() => vi.restoreAllMocks());

describe("fixturen (generert fra en ren origin/main)", () => {
  it("peker på en eksakt main-commit, dekker alle scenarier på begge flater, og scenariosettet er stort nok (minst 60 historier/fraser)", () => {
    expect(baseline.baseline).toBe("origin/main");
    expect(baseline.baseline_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(60);
    expect(baseline.scenarios.map((s) => s.id)).toEqual(SCENARIOS.map((s) => s.id));
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length);
    for (const s of baseline.scenarios) for (const channel of CHANNELS) expect(s[channel], `${s.id}/${channel}`).toBeDefined();
  });

  it("baseline viser at main ALDRI kaller markRestricted og alltid lagrer med nøyaktig tre argumenter (det er det flagg AV må gjenta)", () => {
    for (const s of baseline.scenarios) {
      for (const channel of CHANNELS) {
        const o = s[channel];
        expect(o.marks, `${s.id}/${channel}`).toBe(0);
        for (const row of o.saved) expect(row.argc, `${s.id}/${channel}`).toBe(3);
      }
    }
  });

  it("scenariosettet er ikke trivielt: begge sensitivitetsutfall, sky- og lokalruter, hurtigbane, råd, feilbaner og minst 20 scenarier med varianten uten tidligere meldinger eller låst tur", () => {
    const gateways = baseline.scenarios.flatMap((s) => CHANNELS.flatMap((c) => s[c].gateway));
    expect(new Set(gateways.map((g) => g.sensitivity))).toEqual(new Set(["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED"]));
    expect(gateways.some((g) => g.preference?.[0] === "anthropic")).toBe(true);
    expect(gateways.some((g) => g.preference?.[0] === "gemma_local")).toBe(true);
    const routed = new Set(baseline.scenarios.flatMap((s) => CHANNELS.map((c) => ("routed" in s[c].result ? s[c].result.routed : "thrown"))));
    expect([...routed].sort()).toEqual(["blocked", "fast", "model", "thrown"]);
    const logs = new Set(baseline.scenarios.flatMap((s) => CHANNELS.flatMap((c) => s[c].logs)));
    for (const msg of ["q51_cloud_variant_without_sensitive_messages", "d447_tool_turn_local_sensitivity", "d431_cloud_tools_failed_fallback_local", "d432_tool_turn_day_cap_reached", "d380_local_model_rejected_tools_fallback", "d449_fast_delegate_local"]) {
      expect(logs.has(msg), msg).toBe(true);
    }
    const locked = baseline.scenarios.filter((s) => CHANNELS.some((c) => s[c].gateway.some((g) => g.sensitivity === "SECRET_RESTRICTED") || s[c].logs.includes("q51_cloud_variant_without_sensitive_messages")));
    expect(locked.length).toBeGreaterThanOrEqual(20);
  });
});

describe("flagg AV er identisk med main", () => {
  for (const [name, guard] of [["flagget utelatt (slik main.ts gjør det med flagget AV)", undefined], ["restrictedContextGuard: false", "explicit-false" as const]] as const) {
    it(`${name}: hvert scenario x begge flater gir NØYAKTIG samme observasjon som main (modellkall, lagring, svar, logger, minne, jobber, råd)`, async () => {
      const diffs: string[] = [];
      let compared = 0;
      for (const scenario of SCENARIOS) {
        for (const channel of CHANNELS) {
          const got = await runScenario(scenario, channel, guard === undefined ? {} : { guard });
          compared += 1;
          if (channel === "voice" && SPOKEN_MID_SENTENCE.includes(scenario.id)) {
            expect({ routed: "routed" in got.result ? got.result.routed : "thrown", jobs: got.delegate }, scenario.id).toEqual({ routed: "model", jobs: [] });
            continue;
          }
          if (JSON.stringify(got) !== JSON.stringify(expectedFor(scenario.id, channel))) diffs.push(`${scenario.id}/${channel}: ${firstDifference(got, expectedFor(scenario.id, channel))}`);
        }
      }
      expect(compared).toBe(SCENARIOS.length * 2);
      expect(diffs).toEqual([]);
    });
  }
});

describe("kontrolltest: sammenligningen er ikke tom (den oppdager en forskjell når den finnes)", () => {
  it("med flagget PÅ avviker minst 90 av observasjonene fra main (låste turer merkes og leser merker) - og scenariene med gamle merker er blant dem", async () => {
    const differing = new Set<string>();
    for (const scenario of SCENARIOS) {
      for (const channel of CHANNELS) {
        const got = await runScenario(scenario, channel, { guard: true });
        if (JSON.stringify(got) !== JSON.stringify(expectedFor(scenario.id, channel))) differing.add(`${scenario.id}/${channel}`);
      }
    }
    expect(differing.size).toBeGreaterThanOrEqual(90);
    for (const channel of CHANNELS) {
      expect(differing.has(`restricted_neutral_recent.github/${channel}`)).toBe(true);
      expect(differing.has(`empty.finance/${channel}`)).toBe(true);
      expect(differing.has(`fast.cost/${channel}`)).toBe(true);
      expect(differing.has(`fast.status/${channel}`)).toBe(true); // F-A4: selvdiagnose/status kan bære AI-kost i øre og er nå merket begrenset
    }
  });

  it("scenarier som ALDRI berører noe begrenset er identiske med main også med flagget PÅ (vakten endrer ikke vanlige turer)", async () => {
    for (const id of ["clean.github", "clean.plain", "clean.email", "empty.plain", "empty.github", "pr_then_clean.github", "fast.help", "fast.light", "council.explicit", "error.budget", "daycap.github"]) {
      const scenario = SCENARIOS.find((s) => s.id === id)!;
      for (const channel of CHANNELS) {
        const got = await runScenario(scenario, channel, { guard: true });
        // `rows_after`/`events` er like fordi ingenting merkes; kun én log-forskjell er mulig (ingen) - hele observasjonen skal være lik main.
        expect(JSON.stringify(got), `${id}/${channel}`).toBe(JSON.stringify(expectedFor(id, channel)));
      }
    }
  });
});

/** Første felt som skiller to observasjoner (for en lesbar feilmelding). */
function firstDifference(got: Observation, want: Observation): string {
  for (const key of Object.keys(want) as Array<keyof Observation>) {
    if (JSON.stringify(got[key]) !== JSON.stringify(want[key])) return `${key}: fikk ${JSON.stringify(got[key]).slice(0, 300)} - main ${JSON.stringify(want[key]).slice(0, 300)}`;
  }
  return "ukjent forskjell (nøkler)";
}
