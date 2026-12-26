import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Ev17AgeSubject, Ev17MeasuredAge, PgCredentialAgeSource } from "@jarvis/core";
import type { CredentialAgeSource, MeasuredCredentialAge } from "@jarvis/self-modification";
import type { ConnectorStatus } from "@jarvis/tool-gateway";
import { buildEvolutionReport, credentialsSection, type EvolutionContext, type EvolutionSourceDeps } from "../src/evolution-source.ts";

/**
 * WP-MC5b (K6): EV-17-seksjonen far MALT alder for refs som er registrert i per-org-registeret. DIFFERENSIALET: uten kilde, med en kilde som ikke har noen rad for tilkoblingene, og med en kilde som kun svarer for ikke-konfigurerte eller ukjente tilkoblinger er
 * seksjonen BYTE-FOR-BYTE den samme som for WP-MC5b (teksten er last her som en bokstavelig streng). Med maling: `assessCredential` (uendret) gir helsen som svarer til rotasjonsstatusen. En kilde som kaster eller svarer feil form gir aldri en fabrikkert alder (M2) og
 * lekker aldri meldingsteksten (L2). Ingen verdi, ingen lokator, ingen database her (pool er et skall).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const LEGACY_NOTE =
  "Utløpsdato er ikke målt (leverandørene oppgir den ikke i registeret) - vurderingen dekker tilstand og fornyelsesfeil, ikke utløp. Fornyelse utføres av tilkoblingene selv; nye nøkler, OAuth-samtykke og kontoer er alltid eier/ekstern port.";
const LEGACY_SOURCE = "connector-registeret (presence + siste tilstand; aldri verdier)";

const connector = (id: string, configured: boolean, health: ConnectorStatus["health"] = null, credentials: string[] = []): ConnectorStatus =>
  ({ id, display_name: id, category: "integration" as never, configured, credentials: credentials.map((ref) => ({ ref, configured })), test_method: "presence_only", health });
const healthy = { state: "healthy", at: NOW.toISOString() };

function deps(connectors: ConnectorStatus[], credentialAges?: CredentialAgeSource): EvolutionSourceDeps {
  return {
    pool: { query: async () => ({ rows: [], rowCount: 0 }) } as never, tenantId: "t1", now: () => NOW, env: {}, ev0Status: () => null, slo: async () => ({}) as never, connectors: async () => connectors,
    killSwitchActive: async () => false, mesh: () => ({}) as never, ...(credentialAges !== undefined ? { credentialAges } : {})
  };
}
const ctxOf = (d: EvolutionSourceDeps): EvolutionContext => ({ pool: d.pool, tenantId: d.tenantId, now: NOW, env: d.env ?? {}, deps: d, shared: {} });

function age(over: Partial<MeasuredCredentialAge> = {}): MeasuredCredentialAge {
  return { ref: "github", status: "ok", phase: "none", risk_class: "C", age_days: 10, max_age_days: 90, deadline: iso(NOW.getTime() + 80 * DAY), soon_hours: 14 * 24, rows: 1, ...over };
}
const ageFor = (ref: string, status: MeasuredCredentialAge["status"], phase: MeasuredCredentialAge["phase"] = "none"): MeasuredCredentialAge => {
  switch (status) {
    case "ok": return age({ ref, status, phase });
    case "due_soon": return age({ ref, status, phase, age_days: 80, deadline: iso(NOW.getTime() + 10 * DAY) });
    case "overdue": return age({ ref, status, phase, age_days: 100, deadline: iso(NOW.getTime() - 10 * DAY) });
    case "stale": return age({ ref, status, phase, age_days: 400, deadline: iso(NOW.getTime() - 200 * DAY) });
    case "special": return age({ ref, status, phase, risk_class: "special", age_days: null, max_age_days: null, deadline: null });
  }
};
const sourceOf = (answer: unknown): CredentialAgeSource => ({ measure: async () => answer as never });
const mapOf = (...ages: MeasuredCredentialAge[]): Map<string, MeasuredCredentialAge> => new Map(ages.map((a) => [a.ref, a]));

const world = (): ConnectorStatus[] => [
  connector("github", true, healthy, ["GITHUB_TOKEN"]), connector("gmail", true, { state: "unauthorized", at: NOW.toISOString() }), connector("notion", true, null), connector("slack", false, null), connector("stripe", true, healthy)
];

describe("typekompatibilitet (kompileringsbevis): core-kilden er EV-17-porten", () => {
  it("PgCredentialAgeSource kan brukes som CredentialAgeSource, og Ev17MeasuredAge/Ev17AgeSubject er strukturelt identiske med EV-17s typer (begge veier)", () => {
    const core = null as unknown as PgCredentialAgeSource;
    const asPort: CredentialAgeSource = core; // kompilerer kun hvis strukturene er kompatible
    const m: Ev17MeasuredAge = age();
    const back: MeasuredCredentialAge = m;
    const again: Ev17MeasuredAge = back;
    const subject: Ev17AgeSubject = { ref: "a", connector_id: "a", credential_refs: [] };
    expect([asPort === null, again.ref, subject.ref]).toEqual([true, "github", "a"]);
  });
});

describe("DIFFERENSIAL: uten maling er EV-17-seksjonen uendret", () => {
  it("referanseseksjonen (ingen kilde) bærer den gamle teksten og kilden bokstavelig", async () => {
    const s = await credentialsSection(ctxOf(deps(world())));
    expect(s.findings[3]).toBe(LEGACY_NOTE);
    expect(s.source).toBe(LEGACY_SOURCE);
    expect(s.status).toBe("ATTENTION");
    expect(s.findings).toHaveLength(4);
    expect(s.findings[0]).toBe("4 av 5 kjente tilkoblinger er konfigurert; 1 er ikke konfigurert (ikke en feil - bare ikke koblet til).");
    expect(s.findings[1]).toBe("Trenger oppmerksomhet: gmail (refresh_failing, human_external_gate).");
  });

  it("en kilde uten noen rad (tomt kart), en kilde som kun kjenner ikke-konfigurerte tilkoblinger, og ingen kilde gir NOYAKTIG samme seksjon (unntatt en telleline for ikke-konfigurerte)", async () => {
    const reference = await credentialsSection(ctxOf(deps(world())));
    expect(await credentialsSection(ctxOf(deps(world(), sourceOf(new Map()))))).toEqual(reference);
    expect(await credentialsSection(ctxOf(deps(world(), sourceOf(mapOf()))))).toEqual(reference);
    const onlyUnconfigured = await credentialsSection(ctxOf(deps(world(), sourceOf(mapOf(ageFor("slack", "overdue"))))));
    expect(onlyUnconfigured.findings.slice(0, 4)).toEqual(reference.findings);
    expect(onlyUnconfigured.findings[4]).toBe("1 tilkoblinger har registrerte refs i per-org-registeret, men er ikke konfigurert i den eldre stien (ikke vurdert her).");
    expect(onlyUnconfigured.status).toBe(reference.status);
    expect(onlyUnconfigured.summary_no).toBe(reference.summary_no);
    expect(onlyUnconfigured.source).toBe(LEGACY_SOURCE);
  });

  it("en frisk verden er OK uten kilde og OK med en tom kilde (samme sammendrag)", async () => {
    const fine = [connector("github", true, healthy), connector("notion", true, healthy)];
    const a = await credentialsSection(ctxOf(deps(fine)));
    const b = await credentialsSection(ctxOf(deps(fine, sourceOf(new Map()))));
    expect(a.status).toBe("OK");
    expect(b).toEqual(a);
    expect(a.summary_no).toBe("2 konfigurerte tilkoblinger uten kjente feil.");
  });

  it("refs UTEN rad er uendret selv om andre refs har maling: seksjonens linje for dem er den samme som uten kilde", async () => {
    const without = await credentialsSection(ctxOf(deps(world())));
    const withOne = await credentialsSection(ctxOf(deps(world(), sourceOf(mapOf(ageFor("stripe", "ok"))))));
    // gmail (feilende fornyelse) star med nøyaktig samme beskrivelse
    expect(without.findings[1]).toBe("Trenger oppmerksomhet: gmail (refresh_failing, human_external_gate).");
    expect(withOne.findings[1]).toBe(without.findings[1]);
    expect(withOne.status).toBe("ATTENTION");
  });
});

describe("EV-17 med MALT alder", () => {
  it("overdue (klasse C, 100 d av maks 90) gir expired + owner_alert og en alderslinje; ok/special gir ingen oppmerksomhet", async () => {
    const s = await credentialsSection(ctxOf(deps([connector("github", true, healthy), connector("stripe", true, healthy), connector("slack", true, healthy)], sourceOf(mapOf(ageFor("github", "overdue"), ageFor("stripe", "ok"), ageFor("slack", "special"))))));
    expect(s.status).toBe("ATTENTION");
    expect(s.findings[1]).toBe("Trenger oppmerksomhet: github (expired, owner_alert; klasse C, alder 100 d av maks 90 d (overdue)).");
    expect(s.findings[3]).toContain("Alder er målt for 3 av 3 konfigurerte tilkoblinger");
    expect(s.findings[3]).not.toContain("Utløpsdato er ikke målt (leverandørene");
    expect(s.findings[3]).toContain("ikke leverandørens egen utløpsdato");
    expect(s.source).toBe("connector-registeret (presence + siste tilstand) og per-org-registeret (målt alder); aldri verdier");
    expect(s.summary_no).toBe("1 tilkobling(er) trenger oppmerksomhet.");
  });

  it("due_soon gir expiring_soon (klassens vindu, ikke 24 t); alt ok gir OK og en alderslinje", async () => {
    const soon = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], sourceOf(mapOf(ageFor("github", "due_soon"))))));
    expect(soon.status).toBe("ATTENTION");
    expect(soon.findings[1]).toBe("Trenger oppmerksomhet: github (expiring_soon, owner_alert; klasse C, alder 80 d av maks 90 d (due_soon)).");
    const fine = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], sourceOf(mapOf(ageFor("github", "ok"))))));
    expect(fine.status).toBe("OK");
    expect(fine.summary_no).toBe("1 konfigurerte tilkoblinger uten kjente feil.");
    expect(fine.findings[1]).toBe("Ingen konfigurert tilkobling har feilende fornyelse eller dårlig tilstand.");
    expect(fine.findings[3]).toContain("Alder er målt for 1 av 1 konfigurerte tilkoblinger");
  });

  it("hendelsesstyrt rotasjonskrav og pagaende rotasjon er expired med fasen i teksten, selv om kalenderen er ok", async () => {
    const required = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], sourceOf(mapOf(ageFor("github", "ok", "rotation_required"))))));
    expect(required.findings[1]).toBe("Trenger oppmerksomhet: github (expired, owner_alert; rotasjon påkrevd; klasse C, alder 10 d av maks 90 d (ok)).");
    const rotating = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], sourceOf(mapOf(ageFor("github", "ok", "rotating"))))));
    expect(rotating.findings[1]).toContain("rotasjon pågår");
  });

  it("stale uten baseline (alder kan ikke males) er expired, aldri ok; teksten sier hvorfor", async () => {
    const m = age({ ref: "github", status: "stale", deadline: null, age_days: null });
    const s = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], sourceOf(mapOf(m)))));
    expect(s.status).toBe("ATTENTION");
    expect(s.findings[1]).toBe("Trenger oppmerksomhet: github (expired, owner_alert; klasse C, alder kan ikke måles (siste rotasjon er ikke registrert eller ugyldig)).");
  });

  it("special beskrives som uten kalenderfrist nar den ellers star med en feil; en annen feiltilstand (refresh feiler) vinner over malt alder", async () => {
    const s = await credentialsSection(ctxOf(deps([connector("gmail", true, { state: "unauthorized", at: NOW.toISOString() })], sourceOf(mapOf(ageFor("gmail", "special"))))));
    expect(s.findings[1]).toBe("Trenger oppmerksomhet: gmail (refresh_failing, human_external_gate; special (ingen kalenderfrist)).");
    const s2 = await credentialsSection(ctxOf(deps([connector("gmail", true, { state: "unauthorized", at: NOW.toISOString() })], sourceOf(mapOf(ageFor("gmail", "overdue"))))));
    expect(s2.findings[1]).toContain("gmail (refresh_failing, human_external_gate;");
  });

  it("kilden far KUN connector-id-er og statiske ref-NAVN (aldri en verdi), tenantens id og klokken; ikke-konfigurerte tilkoblinger er med (for tellingen)", async () => {
    const seen: Array<{ tenant_id: string; subjects: readonly { ref: string; connector_id: string; credential_refs: readonly string[] }[]; now: Date }> = [];
    const source: CredentialAgeSource = { measure: async (q) => { seen.push({ tenant_id: q.tenant_id, subjects: q.subjects, now: q.now }); return new Map(); } };
    const withOptional = { ...connector("github", true, healthy, ["GITHUB_TOKEN"]), optional_credentials: [{ ref: "GITHUB_APP_KEY", configured: false }] };
    await credentialsSection(ctxOf(deps([withOptional, connector("slack", false, null, ["SLACK_TOKEN"])], source)));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.tenant_id).toBe("t1");
    expect(seen[0]?.now.toISOString()).toBe(NOW.toISOString());
    expect(seen[0]?.subjects).toEqual([
      { ref: "github", connector_id: "github", credential_refs: ["GITHUB_TOKEN", "GITHUB_APP_KEY"] },
      { ref: "slack", connector_id: "slack", credential_refs: ["SLACK_TOKEN"] }
    ]);
    expect(Object.keys(seen[0]?.subjects[0] ?? {}).sort()).toEqual(["connector_id", "credential_refs", "ref"]);
  });

  it("ingen kilde blir spurt nar connector-registeret er tomt (seksjonen er UNKNOWN som for)", async () => {
    let calls = 0;
    const s = await credentialsSection(ctxOf(deps([], { measure: async () => { calls += 1; return new Map(); } })));
    expect(s.status).toBe("UNKNOWN");
    expect(calls).toBe(0);
  });
});

describe("EV-17: en kilde som feiler eller svarer feil gir aldri en fabrikkert alder (M2) og lekker aldri meldingsteksten (L2)", () => {
  it("en kilde som kaster: seksjonen er ATTENTION med feilklassen, den gamle teksten star, og vurderingen av tilstand er uendret", async () => {
    const boom: CredentialAgeSource = { measure: async () => { throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432 (db=jarvis, user=jarvis_app)"), { code: "ECONNREFUSED" }); } };
    const s = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], boom)));
    expect(s.status).toBe("ATTENTION");
    expect(s.summary_no).toBe("Registrert alder kunne ikke måles fullt ut (1 konfigurerte tilkoblinger uten andre kjente feil).");
    expect(s.findings[3]).toBe(LEGACY_NOTE);
    expect(s.findings[4]).toBe("Registrert alder kunne ikke leses (målingen feilet (Error/ECONNREFUSED)): utløp er ikke målt for noen tilkobling.");
    const text = JSON.stringify(s);
    for (const leak of ["10.0.0.5", "5432", "db=jarvis", "jarvis_app", "connect ECONNREFUSED"]) expect(text, leak).not.toContain(leak);
    expect(s.source).toBe(LEGACY_SOURCE);
  });

  it("en kilde som kaster synkront far samme behandling; en feil sammen med en ekte feil beholder den ekte feilen i sammendraget", async () => {
    const sync: CredentialAgeSource = { measure: () => { throw new TypeError("x"); } };
    const s = await credentialsSection(ctxOf(deps([connector("gmail", true, { state: "unauthorized", at: NOW.toISOString() })], sync)));
    expect(s.summary_no).toBe("1 tilkobling(er) trenger oppmerksomhet.");
    expect(s.findings.at(-1)).toBe("Registrert alder kunne ikke leses (målingen feilet (TypeError)): utløp er ikke målt for noen tilkobling.");
  });

  const wrongShapes: Array<[string, unknown]> = [["undefined", undefined], ["null", null], ["liste", []], ["objekt", {}], ["tall", 5], ["streng", "ok"]];
  for (const [name, answer] of wrongShapes) {
    it(`et svar som ikke er et kart (${name}) er «ikke malt» (invalid_answer), ikke «frisk»`, async () => {
      const s = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], sourceOf(answer))));
      expect(s.status).toBe("ATTENTION");
      expect(s.findings.at(-1)).toBe("Registrert alder kunne ikke leses (målingen feilet (invalid_answer)): utløp er ikke målt for noen tilkobling.");
    });
  }

  it("ugyldige oppforinger (feil form, feil ref, ukjent tilkobling, ikke-streng nokkel) forkastes og telles; gyldige i samme svar brukes fortsatt", async () => {
    const answer = new Map<unknown, unknown>([
      ["github", { ...ageFor("github", "overdue"), status: "fine" }], // feil form
      ["stripe", ageFor("github", "overdue")], // nokkel og ref er ulike
      ["ukjent", ageFor("ukjent", "overdue")], // ikke en kjent tilkobling
      [7, ageFor("github", "overdue")], // ikke-streng nokkel
      ["notion", ageFor("notion", "overdue")] // gyldig
    ]);
    const s = await credentialsSection(ctxOf(deps([connector("github", true, healthy), connector("stripe", true, healthy), connector("notion", true, healthy)], sourceOf(answer))));
    expect(s.status).toBe("ATTENTION");
    expect(s.findings[1]).toBe("Trenger oppmerksomhet: notion (expired, owner_alert; klasse C, alder 100 d av maks 90 d (overdue)).");
    expect(s.findings).toContain("4 målinger fra per-org-registeret hadde ugyldig form og er ikke brukt (ukjent, ikke «frisk»).");
    expect(s.findings[3]).toContain("Alder er målt for 1 av 3 konfigurerte tilkoblinger");
  });

  it("alle forkastet gir den gamle teksten (ingen maling brukt) og ATTENTION med et sammendrag om ufullstendig maling", async () => {
    const s = await credentialsSection(ctxOf(deps([connector("github", true, healthy)], sourceOf(new Map([["github", { nonsense: true }]])))));
    expect(s.status).toBe("ATTENTION");
    expect(s.findings[3]).toBe(LEGACY_NOTE);
    expect(s.summary_no).toBe("Registrert alder kunne ikke måles fullt ut (1 konfigurerte tilkoblinger uten andre kjente feil).");
    expect(s.source).toBe(LEGACY_SOURCE);
  });
});

describe("hele evolusjonsrapporten", () => {
  it("rapporten har fortsatt acts:false, EV-17 star pa samme plass, og malt alder vises i seksjonen (aldri en verdi)", async () => {
    const d = { ...deps([connector("github", true, healthy)], sourceOf(mapOf(ageFor("github", "overdue")))), pool: { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined }) } as never };
    const report = await buildEvolutionReport(d);
    expect(report.acts).toBe(false);
    const ev17 = report.sections.find((x) => x.ev === "EV-17");
    expect(ev17?.status).toBe("ATTENTION");
    expect(ev17?.findings.join("\n")).toContain("klasse C, alder 100 d av maks 90 d (overdue)");
    expect(JSON.stringify(ev17)).not.toMatch(/token|secret|password|orgs\//i);
  });
});

describe("kildevakt: wiring i main.ts er liten, isolert og uten ny planlegger", () => {
  const MAIN = readFileSync(join(ROOT, "apps/api/src/main.ts"), "utf8");
  const WIRING = readFileSync(join(ROOT, "apps/api/src/vault-v2-wiring.ts"), "utf8");

  it("evolutionSourceDeps far credentialAges kun nar kilden finnes (flagget AV: ingen nøkkel i objektet)", () => {
    expect(MAIN.match(/vaultV2\.credentialAges/g)?.length).toBe(2);
    expect(MAIN).toContain("...(vaultV2.credentialAges !== undefined ? { credentialAges: vaultV2.credentialAges } : {})");
  });

  it("rotasjonsmalingen rir pa det EKSISTERENDE daglige credential-sveipet: ett kall, ETTER helsesveipet (i finally: kjorer selv om helsesveipet feiler; A-L9), i samme callback; ingen ny DailyScheduler", () => {
    expect(MAIN.match(/vaultV2\.rotationSweep\(/g)?.length).toBe(1);
    const sweepJob = MAIN.indexOf('"connector-health-sweep"');
    // WP-MC9 del b: kallet går over org-runtimens rotasjonsmål (`sweepRotationTargets`; AV = kun eierens primærtenant, se wpmc9-startup-wiring); fortsatt ETT kallsted, etter helsesveipet, i samme finally.
    const call = MAIN.indexOf("await sweepRotationTargets(orgRuntime, (tenantId) => vaultV2.rotationSweep(tenantId), owner.tenant_id);");
    const health = MAIN.indexOf("await runConnectorHealthSweep(toolGateway, ownerIdentity)");
    expect(sweepJob).toBeGreaterThan(-1);
    expect(health).toBeGreaterThan(sweepJob);
    // malingen kommer ETTER helsesveipet, og stoer i en `finally` slik at en feil i helsesveipet ikke hopper over den
    expect(call).toBeGreaterThan(health);
    expect(MAIN.slice(health, call)).toMatch(/\}\s*finally\s*\{\s*$/);
    expect(MAIN.slice(sweepJob, call)).not.toMatch(/new DailyScheduler/);
    expect(MAIN).not.toContain("vault-rotation-sweep"); // ingen ny jobb: oppgavefamilielistene (wpci0) er uendret
  });

  it("vault-v2-wiring bygger kilden og sveipet kun for observe/enforce; AV er de frosne no-opene", () => {
    expect(WIRING).toContain("credentialAges: undefined, rotationSweep: async () => SWEEP_OFF");
    expect(WIRING).toContain("credentialAges: new PgCredentialAgeSource(args.pool, { environment, onInvalid })");
  });
});
