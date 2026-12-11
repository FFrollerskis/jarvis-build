import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Ev17ConnectionSubject, Ev17MeasuredConnection, PgConnectionStatusSource } from "@jarvis/core";
import type { ConnectionStatusSource, CredentialConnectionSubject, MeasuredConnectionStatus } from "@jarvis/self-modification";
import { credentialsSection } from "../src/evolution-source.ts";
import { BATTERY, NOW, age, connector, ctxOf, depsOf, healthy, unauthorized } from "./support/ev17-battery.ts";

/**
 * WP-MC6a (K7, CN5): EV-17-seksjonen får TILKOBLINGSSTATUS fra SAMME register (`ConnectionStatusSource`) uten at `assessCredential` er endret.
 *  A. DIFFERENSIALET mot LITERAL main: baseline-fixturen (`fixtures/wpmc6a-ev17-main-baseline.json`) er tatt opp fra `credentialsSection` slik den var på `origin/main` (81b36cda) FØR denne pakken rørte den. Uten kilde OG med en kilde uten noen rad er hele seksjonen (alle felt, hver tekst) NØYAKTIG lik baselinen for hele batteriet.
 *  B. med måling: hver måling gir den helsen `assessCredential` (uendret) forstår; ingen verdi, ingen meldingstekst fra en feilende kilde; en kilde som svarer feil form gir aldri en fabrikkert status (M2).
 *  C. kompileringsbevis: core-kilden er EV-17-porten (typene er strukturelt identiske, begge veier).
 */
const FIXTURE = JSON.parse(readFileSync(join(fileURLToPath(new URL("./fixtures/", import.meta.url)), "wpmc6a-ev17-main-baseline.json"), "utf8")) as { generatedFrom: string; cases: Record<string, unknown> };

const status = (ref: string, measure: MeasuredConnectionStatus["measure"], connections = 1): MeasuredConnectionStatus => ({ ref, measure, connections });
const sourceOf = (answer: unknown): ConnectionStatusSource => ({ measure: async () => answer as never });
const mapOf = (...items: MeasuredConnectionStatus[]): Map<string, MeasuredConnectionStatus> => new Map(items.map((s) => [s.ref, s]));

const world = () => [
  connector("github", true, healthy, ["JARVIS_GITHUB_TOKEN"]), connector("gmail", true, unauthorized, ["JARVIS_EMAIL_TOKEN"]), connector("notion", true, null), connector("slack", false, null), connector("stripe", true, healthy)
];

describe("C: kompileringsbevis (core-kilden er EV-17-porten)", () => {
  it("PgConnectionStatusSource kan brukes som ConnectionStatusSource, og typene er strukturelt identiske begge veier", () => {
    const core = null as unknown as PgConnectionStatusSource;
    const asPort: ConnectionStatusSource = core; // kompilerer kun hvis strukturene er kompatible
    const m: Ev17MeasuredConnection = status("slack", "degraded");
    const back: MeasuredConnectionStatus = m;
    const again: Ev17MeasuredConnection = back;
    const subject: Ev17ConnectionSubject = { ref: "a", connector_id: "a" };
    const port: CredentialConnectionSubject = subject;
    const coreSubject: Ev17ConnectionSubject = port;
    expect([asPort === null, again.ref, coreSubject.ref]).toEqual([true, "slack", "a"]);
  });
});

describe("A: DIFFERENSIAL mot literal main (baseline tatt opp fra origin/main)", () => {
  it("baselinen dekker nøyaktig batteriet (ingen foreldet eller manglende sak), og er tatt opp fra main", () => {
    expect(FIXTURE.generatedFrom).toContain("origin/main 81b36cda");
    expect(Object.keys(FIXTURE.cases).sort()).toEqual(BATTERY.map((c) => c.name).sort());
    expect(BATTERY.length).toBeGreaterThanOrEqual(15);
  });

  it.each(BATTERY.map((c) => [c.name]))("%s: uten kilde er seksjonen NØYAKTIG lik main (alle felt og hver tekst)", async (name) => {
    const c = BATTERY.find((x) => x.name === name)!;
    const section = await credentialsSection(ctxOf(depsOf(c.connectors, c.credentialAges !== undefined ? { credentialAges: c.credentialAges } : {})));
    expect(section).toEqual(FIXTURE.cases[name]);
    expect(JSON.stringify(section)).toBe(JSON.stringify(FIXTURE.cases[name]));
  });

  it.each(BATTERY.map((c) => [c.name]))("%s: med en kilde som ikke har noen rad (tomt kart) er seksjonen NØYAKTIG lik main", async (name) => {
    const c = BATTERY.find((x) => x.name === name)!;
    const section = await credentialsSection(ctxOf(depsOf(c.connectors, { ...(c.credentialAges !== undefined ? { credentialAges: c.credentialAges } : {}), connectionStatus: sourceOf(new Map()) })));
    expect(section).toEqual(FIXTURE.cases[name]);
    expect(JSON.stringify(section)).toBe(JSON.stringify(FIXTURE.cases[name]));
  });
});

describe("B: med måling", () => {
  const section = (items: MeasuredConnectionStatus[], connectors: unknown = world()) => credentialsSection(ctxOf(depsOf(connectors, { connectionStatus: sourceOf(mapOf(...items)) })));
  const attention = (s: Awaited<ReturnType<typeof section>>): string => s.findings.find((f) => f.startsWith("Trenger oppmerksomhet:")) ?? "";

  it("tilbakekalt uten erstatning gir helsen revoked (owner_alert), og slår en eksisterende refresh-feil (rekkefølgen i assessCredential er uendret)", async () => {
    const s = await section([status("gmail", "revoked_without_replacement", 2)]);
    expect(attention(s)).toBe("Trenger oppmerksomhet: gmail (revoked, owner_alert; tilkoblingsregisteret: tilbakekalt uten erstatning, 2 registrert(e)).");
    expect(s.status).toBe("ATTENTION");
    expect(s.summary_no).toBe("1 tilkobling(er) trenger oppmerksomhet.");
  });

  it("utløpt verifisering gir expired for en frisk tilkobling; mislykket verifisering og degradert gir refresh_failing", async () => {
    expect(attention(await section([status("github", "verification_expired")]))).toBe("Trenger oppmerksomhet: github (expired, owner_alert; tilkoblingsregisteret: verifisering utløpt, 1 registrert(e)); gmail (refresh_failing, human_external_gate).");
    expect(attention(await section([status("stripe", "verification_failed")]))).toContain("stripe (refresh_failing, owner_alert; tilkoblingsregisteret: verifisering mislykket, 1 registrert(e))");
    expect(attention(await section([status("github", "degraded", 3)]))).toContain("github (refresh_failing, owner_alert; tilkoblingsregisteret: degradert (rotasjon eller verifisering), 3 registrert(e))");
  });

  it("linjene om tilkoblingsregisteret: tellelinje og kildestreng legges KUN til når noe er målt; de andre linjene er uendret", async () => {
    const reference = await credentialsSection(ctxOf(depsOf(world())));
    const s = await section([status("github", "degraded")]);
    expect(s.findings.slice(0, 3)).toEqual([reference.findings[0], expect.any(String), reference.findings[2]]);
    expect(s.findings[3]).toBe(reference.findings[3]);
    expect(s.findings[4]).toBe("Tilkoblingsstatus fra tilkoblingsregisteret (samme register som Connections Center): 1 av 4 konfigurerte tilkoblinger har en registrert tilstand som trenger oppmerksomhet (verifisering utløpt eller mislykket, degradert, eller tilbakekalt uten erstatning); resten har ingen registrert avvik. Ingen rotasjon utføres herfra.");
    expect(s.findings).toHaveLength(5);
    expect(s.source).toBe("connector-registeret (presence + siste tilstand; aldri verdier); tilkoblingsstatus fra tilkoblingsregisteret");
  });

  it("sammen med målt alder: begge beskrivelsene står i samme attention-linje, og kilden nevner begge registrene", async () => {
    const s = await credentialsSection(ctxOf(depsOf(world(), {
      connectionStatus: sourceOf(mapOf(status("github", "degraded"))),
      credentialAges: { measure: async () => new Map([["github", age({ ref: "github", status: "due_soon", age_days: 80, deadline: new Date(NOW.getTime() + 10 * 86_400_000).toISOString() })]]) as never }
    })));
    expect(attention(s)).toContain("github (refresh_failing, owner_alert; klasse C, alder 80 d av maks 90 d (due_soon); tilkoblingsregisteret: degradert (rotasjon eller verifisering), 1 registrert(e))");
    expect(s.source).toBe("connector-registeret (presence + siste tilstand) og per-org-registeret (målt alder); aldri verdier; tilkoblingsstatus fra tilkoblingsregisteret");
  });

  it("en måling for en tilkobling som ikke er konfigurert i den eldre stien vurderes ikke (kun telt)", async () => {
    const s = await section([status("slack", "revoked_without_replacement")]);
    const reference = await credentialsSection(ctxOf(depsOf(world())));
    expect(s.findings.slice(0, 4)).toEqual(reference.findings);
    expect(s.findings[4]).toBe("1 tilkoblinger har registrerte tilkoblinger i tilkoblingsregisteret, men er ikke konfigurert i den eldre stien (ikke vurdert her).");
    expect(s.status).toBe(reference.status);
    expect(s.source).toBe(reference.source);
  });

  it("alt ok med en måling: en frisk verden blir ATTENTION når en tilkobling er degradert, og forblir OK uten måling", async () => {
    const ok = [connector("github", true, healthy), connector("stripe", true, healthy)];
    expect((await credentialsSection(ctxOf(depsOf(ok)))).status).toBe("OK");
    const s = await section([status("stripe", "verification_expired")], ok);
    expect(s.status).toBe("ATTENTION");
    expect(s.summary_no).toBe("1 tilkobling(er) trenger oppmerksomhet.");
  });
});

describe("B2: en kilde som kaster eller svarer feil gir aldri en fabrikkert status (M2) og lekker aldri meldingsteksten (L2)", () => {
  const SECRETISH = ["hemmelig", "melding", "9f8e7d6c5b4a"].join("-"); // bygget ved kjøring: en sentinel som ligner en nøkkel står aldri som bokstav i kilden
  const run = (source: ConnectionStatusSource, connectors: unknown = world()) => credentialsSection(ctxOf(depsOf(connectors, { connectionStatus: source })));

  it("kaster: feilklassen står i en linje, statusen er ATTENTION, og ingen tilkobling får en måling", async () => {
    const s = await run({ measure: async () => { throw new Error(SECRETISH); } });
    expect(JSON.stringify(s)).not.toContain(SECRETISH);
    expect(s.findings.at(-1)).toBe("Tilkoblingsstatus kunne ikke leses (målingen feilet (Error)): registrerte tilkoblinger er ikke vurdert.");
    expect(s.status).toBe("ATTENTION");
    const healthyWorld = await run({ measure: async () => { throw new Error(SECRETISH); } }, [connector("github", true, healthy)]);
    expect(healthyWorld.status).toBe("ATTENTION");
    expect(healthyWorld.summary_no).toBe("Tilkoblingsstatus kunne ikke måles fullt ut (1 konfigurerte tilkoblinger uten andre kjente feil).");
    expect(healthyWorld.source).toBe("connector-registeret (presence + siste tilstand; aldri verdier)");
  });

  it("svarer noe annet enn et kart, eller ugyldig form/ukjent nøkkel/feil ref: avvist og telt (ukjent, ikke «frisk»)", async () => {
    expect((await run(sourceOf({ github: status("github", "degraded") }))).findings.at(-1)).toBe("Tilkoblingsstatus kunne ikke leses (målingen feilet (invalid_answer)): registrerte tilkoblinger er ikke vurdert.");
    const bad = await run(sourceOf(new Map<string, unknown>([
      ["github", { ref: "github", measure: "fine", connections: 1 }], ["not_a_connector", status("not_a_connector", "degraded")], ["gmail", status("github", "degraded")], ["stripe", { ref: "stripe", measure: "degraded", connections: 0 }]
    ])));
    expect(bad.findings.at(-1)).toBe("4 svar fra tilkoblingsregisteret hadde ugyldig form og er ikke brukt (ukjent, ikke «frisk»).");
    expect(bad.status).toBe("ATTENTION");
    expect(bad.findings.some((f) => f.startsWith("Tilkoblingsstatus fra tilkoblingsregisteret"))).toBe(false);
  });

  it("kilden får KUN connector-id-er (ingen credential-navn, ingen verdier), tenant og klokke", async () => {
    const seen: unknown[] = [];
    await run({ measure: async (q) => { seen.push(q); return new Map(); } });
    expect(seen).toEqual([{ tenant_id: "t1", now: NOW, subjects: world().map((c) => ({ ref: c.id, connector_id: c.id })) }]);
    expect(JSON.stringify(seen)).not.toMatch(/JARVIS_/);
  });
});
