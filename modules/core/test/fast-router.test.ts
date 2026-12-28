import { describe, expect, it } from "vitest";
import { FAST_ROUTE_MAX_CHARS, FAST_ROUTE_PATTERNS, delegationRequestVariants, fastRoute, spokenDelegationAtEdge } from "@jarvis/core";

describe("Fast Router v1 (deterministisk, uten LLM)", () => {
  it("matcher kjente kommandoer", () => {
    expect(fastRoute("status")).toEqual({ kind: "system_status" });
    expect(fastRoute("  Systemstatus ")).toEqual({ kind: "system_status" });
    expect(fastRoute("jobbstatus task-123")).toEqual({ kind: "task_status", task_id: "task-123" });
    expect(fastRoute("opprett jobb: skriv rapport om NAS")).toEqual({
      kind: "create_task",
      goal: "skriv rapport om NAS"
    });
    expect(fastRoute("Opprett jobb rydd garasjen")).toEqual({ kind: "create_task", goal: "rydd garasjen" });
    expect(fastRoute("avbryt jobb task-9")).toEqual({ kind: "cancel_task", task_id: "task-9" });
    expect(fastRoute("hjelp")).toEqual({ kind: "help" });
  });

  it("sender alt annet til intelligent bane", () => {
    expect(fastRoute("hva bør jeg gjøre i dag?")).toBeNull();
    expect(fastRoute("fortell om statusen på livet")).toBeNull();
    expect(fastRoute("")).toBeNull();
  });
});

// EV-1 (D-412): «hva er galt med deg» går til selvdiagnosen (kildebelagt, aldri LLM-gjetting).
describe("fastRoute: self_diagnosis", () => {
  it("gjenkjenner norske og engelske formuleringer", () => {
    for (const text of ["hva er galt med deg", "Hva er galt med deg akkurat nå?", "hva er galt", "hva feiler det på deg", "er du frisk?", "selvdiagnose", "diagnoser deg", "what's wrong with you"]) {
      expect(fastRoute(text), text).toEqual({ kind: "self_diagnosis" });
    }
  });

  it("er presis: vanlige setninger som bare nevner ordene går IKKE hit", () => {
    for (const text of ["hva er galt med bilen min", "hva er galt med denne koden", "er du frisk på å hjelpe meg med skatten", "status"]) {
      expect(fastRoute(text)?.kind, text).not.toBe("self_diagnosis");
    }
  });
});

describe("fastRoute: slo_report (EV-2, D-417)", () => {
  it("gjenkjenner ytelsesspørsmål", () => {
    for (const text of ["hvor bra yter du", "Hvor rask yter du?", "er du treg?", "ytelse", "slo", "tjenestemål", "har noe blitt dårligere", "dataskvalitet"]) {
      expect(fastRoute(text), text).toEqual({ kind: "slo_report" });
    }
  });
  it("er presis: setninger som bare nevner ordene går ikke hit", () => {
    for (const text of ["er du treg til å svare på e-post fra Ola", "ytelse på nettsiden min", "hva er slo"]) {
      expect(fastRoute(text)?.kind, text).not.toBe("slo_report");
    }
  });
});

describe("fastRoute: evolution_report (WP-B, D-452)", () => {
  it("gjenkjenner spørsmål om egen utvikling", () => {
    for (const text of ["hvordan utvikler du deg", "Hvordan utvikler du deg?", "evolusjon", "evolusjonsrapport", "evolusjonsstatus", "evolusjonsporter", "hva kan du forbedre", "hva kan du forbedre hos deg selv?", "hva har du lært", "selvforbedring", "self-improvement"]) {
      expect(fastRoute(text), text).toEqual({ kind: "evolution_report" });
    }
  });
  it("er presis: setninger som bare nevner ordene går ikke hit", () => {
    for (const text of ["evolusjon av arter i boken jeg leser", "hvordan utvikler du deg selv hvis jeg ber om et nytt API", "hva har du lært av e-posten fra Ola", "hva kan du forbedre i koden"]) {
      expect(fastRoute(text)?.kind, text).not.toBe("evolution_report");
    }
  });
});

describe("fastRoute: cost_report og delegate_background (D-424)", () => {
  it("«hva koster du» og varianter gir cost_report", () => {
    for (const text of ["hva koster du", "Hva koster du?", "hva koster det", "hva koster du i måneden", "run-rate", "kostnader", "api-regning", "hvor mye har du kostet", "regningen"]) {
      expect(fastRoute(text), text).toEqual({ kind: "cost_report" });
    }
  });
  it("«… i bakgrunnen» og «bakgrunnsjobb:» gir delegate_background med hele meldingen som prompt", () => {
    const msg = "undersøk i bakgrunnen hva som er status på GitHub-sakene mine, og gi meg en kort rapport";
    expect(fastRoute(msg)).toEqual({ kind: "delegate_background", prompt: msg });
    expect(fastRoute("Bakgrunnsjobb: sammenstill priser fra e-postene mine siste uke")).toEqual({ kind: "delegate_background", prompt: "sammenstill priser fra e-postene mine siste uke" });
    expect(fastRoute("deleger: lag en oppsummering av kalenderen min neste uke")).toMatchObject({ kind: "delegate_background" });
    expect(fastRoute("kan du sjekke e-posten min i bakgrunnen?")).toMatchObject({ kind: "delegate_background" });
  });
  it("er presis: spørsmål OM bakgrunnen, korte og vanlige setninger går ikke hit", () => {
    for (const text of ["hvorfor kjører den i bakgrunnen?", "hva er en bakgrunnsjobb", "er den i bakgrunnen", "i bakgrunnen", "hei", "hva skjer i dag", "hva koster en kaffe i Oslo"]) {
      expect(fastRoute(text)?.kind, text).not.toBe("delegate_background");
      expect(fastRoute(text)?.kind, text).not.toBe("cost_report");
    }
  });
});

// SYSFIX1: bakgrunnsjobb bestilles KUN ved en tydelig bestilling (prefiks, bydeform eller «kan du …»). Spørsmål, listeforespørsler og setninger OM bakgrunnen går til den intelligente banen; ved tvil: ingen jobb.
describe("fastRoute: delegate_background krever en tydelig bestilling (SYSFIX1)", () => {
  const isJob = (text: string): boolean => fastRoute(text)?.kind === "delegate_background";

  it.each([
    // spørreord (også etter tiltale)
    "Hvilke jobber og oppgaver kjører i bakgrunnen?",
    "hvilken jobb går i bakgrunnen nå",
    "Hvilket program kjører i bakgrunnen",
    "hva har du gående i bakgrunnen",
    "hva slags oppgaver ligger i bakgrunnen?",
    "hvor mange jobber går i bakgrunnen",
    "hvor langt er jobben i bakgrunnen kommet",
    "hvorfor kjører den i bakgrunnen?",
    "hvordan går det med jobbene i bakgrunnen",
    "hvem jobber for meg i bakgrunnen",
    "når blir oppgaven i bakgrunnen ferdig",
    "er det noe nytt i bakgrunnen",
    "er den ferdig i bakgrunnen nå",
    "er jobben min i bakgrunnen ferdig",
    "kjører det noe i bakgrunnen",
    "ok Jarvis, hvilke jobber har jeg i bakgrunnen",
    "og hva med e-posten i bakgrunnen?",
    // listeforespørsler
    "vis jobbene i bakgrunnen",
    "vis meg status på oppgavene i bakgrunnen",
    "list alt i bakgrunnen",
    "list opp jobbene i bakgrunnen",
    "list åpne PR-er i bakgrunnen",
    "Vis oversikten over prosjektene i bakgrunnen, takk",
    "kan du vise meg jobbene i bakgrunnen",
    "kan du liste oppgavene i bakgrunnen"
  ])("spørsmål og listeforespørsler blir aldri jobb: «%s»", (text) => {
    expect(isJob(text), text).toBe(false);
  });

  it.each([
    "sjekk hvilke jobber som kjører i bakgrunnen",
    "sjekk hva som skjer i bakgrunnen",
    "sjekk om noe fortsatt kjører i bakgrunnen",
    "finn jobbene du har i bakgrunnen",
    "oppsummer hva som har skjedd i bakgrunnen",
    "kan du sjekke hva som kjører i bakgrunnen?",
    "kan du fortelle meg hvilke jobber som går i bakgrunnen",
    "gjør du noe i bakgrunnen nå?",
    "sjekk du e-posten i bakgrunnen",
    "sjekk ikke e-posten i bakgrunnen",
    "kan du ikke gjøre det i bakgrunnen",
    "ikke start noe i bakgrunnen",
    "bruk av data i bakgrunnen er høyt",
    "kjør i bakgrunnen nå",
    "kan du jobbe i bakgrunnen?",
    "kan du se om det er noe i bakgrunnen",
    "sjekk om det er noen jobber i bakgrunnen",
    "sjekk jobbene i bakgrunnen",
    "finn oppgavene i bakgrunnen",
    "sjekk e-posten, men ikke i bakgrunnen",
    "det går musikk i bakgrunnen mens vi spiser",
    "takk for at den kjører i bakgrunnen hele tiden",
    "jeg hører en lyd i bakgrunnen",
    "jeg vil gjerne ha det i bakgrunnen",
    // infinitiv uten «kan du …» er ingen bestilling
    "sjekke e-posten i bakgrunnen høres lurt ut",
    "hente tallene i bakgrunnen tar vel lang tid",
    "å rydde i notatene i bakgrunnen er jobben din"
  ])("setninger om bakgrunnen, nektelser og setninger uten bestilling blir aldri jobb: «%s»", (text) => {
    expect(isJob(text), text).toBe(false);
  });

  it.each([
    "sjekk e-posten min i bakgrunnen",
    "Undersøk prisene på strøm i bakgrunnen",
    "hent åpne PR-er på tsworkflow/jarvisbuild i bakgrunnen",
    "oppsummer møtene fra i går i bakgrunnen",
    "finn kvitteringene mine i bakgrunnen",
    "lag en oversikt over møtene i bakgrunnen",
    "sammenlign strømprisene i bakgrunnen",
    "i bakgrunnen, sammenlign strømprisene",
    "gå gjennom utgiftene mine i bakgrunnen",
    "gi meg en rapport i bakgrunnen",
    "finn ut hvor mye jeg har brukt, i bakgrunnen",
    "sjekk e-posten min i bakgrunnen og si fra når du er ferdig",
    "finn alt som er nytt i bakgrunnen",
    "sjekk at bygget er grønt, i bakgrunnen",
    "ok Jarvis, sjekk e-posten i bakgrunnen",
    "og så samle status fra prosjektene i bakgrunnen",
    "vennligst rydd i notatene i bakgrunnen",
    "Sjekk e-posten min, og bruk i bakgrunnen bare lokale modeller",
    "Kun lokale modeller: hent åpne PR-er i bakgrunnen",
    "Ikke bruk betalte modeller, men hent åpne PR-er i bakgrunnen",
    "bare lokale modeller, sjekk e-posten i bakgrunnen",
    "gå gjennom mail fra i går i bakgrunnen",
    "start en jobb i bakgrunnen som sjekker e-posten",
    "finn ut hva som skjer med bestillingen i bakgrunnen",
    "undersøk hvor mye strømmen koster i bakgrunnen",
    "Jarvis! Sjekk e-posten i bakgrunnen, takk."
  ])("bydeform blir jobb: «%s»", (text) => {
    expect(isJob(text), text).toBe(true);
  });

  it.each([
    "kan du sjekke e-posten min i bakgrunnen?",
    "Kan du i bakgrunnen samle status fra prosjektene",
    "kunne du undersøke i bakgrunnen hva strømmen koster",
    "vil du samle status fra prosjektene i bakgrunnen",
    "gidder du finne kvitteringene i bakgrunnen",
    "kan du være så snill å rydde i notatene i bakgrunnen",
    "vær så snill og skriv et utkast i bakgrunnen",
    "hei, kan du gjerne sammenligne tilbudene i bakgrunnen"
  ])("høflig «kan du …» blir jobb: «%s»", (text) => {
    expect(isJob(text), text).toBe(true);
  });

  it.each([
    "bakgrunnsjobb: hvilke jobber har jeg gående",
    "Bakgrunnsjobb: list åpne PR-er på repoet",
    "deleger: hva koster det å bytte strømavtale",
    "deleger: vis en oversikt over møtene neste uke"
  ])("prefikset «bakgrunnsjobb:»/«deleger:» er alltid en bestilling: «%s»", (text) => {
    expect(isJob(text), text).toBe(true);
  });

  it("jobben får hele meldingen som prompt også etter de nye reglene (prefikset fjernet)", () => {
    expect(fastRoute("ok, sjekk e-posten min i bakgrunnen")).toEqual({ kind: "delegate_background", prompt: "ok, sjekk e-posten min i bakgrunnen" });
  });

  it("er rask også på lange meldinger rett under taket med mange mellomrom og tilstandsverb", () => {
    for (const text of [`sjekk ${"er ".repeat(600)}x i bakgrunnen`, `kan du ${"være så ".repeat(200)}sjekke ${"\t".repeat(100)}det i bakgrunnen`, `sjekk${" ".repeat(1_900)}i bakgrunnen`]) {
      expect(text.length).toBeLessThanOrEqual(FAST_ROUTE_MAX_CHARS);
      const started = performance.now();
      fastRoute(text);
      expect(performance.now() - started, text.slice(0, 40)).toBeLessThan(100);
    }
  });
});

// SYSFIX1 (review): spørsmål og forespørsler om å få noe fortalt eller listet er aldri en jobb, heller ikke uten spørsmålstegn (tale); tydelige bestillinger (innledende småord, «kan du ikke», bestilling i setning 2, nynorsk) er det.
describe("fastRoute: delegate_background etter review (SYSFIX1)", () => {
  const isJob = (text: string): boolean => fastRoute(text)?.kind === "delegate_background";

  it.each([
    // eksemplene fra gjennomgangen, med og uten spørsmålstegn
    "Gjør den noe i bakgrunnen nå?", "Gjør den noe i bakgrunnen nå",
    "Kan du fortelle meg hva du gjør i bakgrunnen?", "Kan du fortelle meg hva du gjør i bakgrunnen",
    "Se på bildet, hvem er personen i bakgrunnen?", "Se på bildet, hvem er personen i bakgrunnen",
    "Jobb i bakgrunnen feilet, hva skjedde?", "Jobb i bakgrunnen feilet, hva skjedde", "Jobb i bakgrunnen feilet igjen",
    "Gi meg en liste over apper i bakgrunnen", "Kan du gi meg en kort oversikt over prosessene i bakgrunnen", "Gi meg en kort oversikt over møtene i bakgrunnen", "Gi oss status i bakgrunnen",
    "Sjekk e-posten, men ikkje i bakgrunnen",
    "Oppdater meg på hva du har gående i bakgrunnen", "oppdater oss om e-posten i bakgrunnen",
    // uten høflighetsform og med spørsmålstegn: aldri
    "hent åpne PR-er i bakgrunnen?", "sjekk e-posten i bakgrunnen? 🙂", "Sjekk e-posten i bakgrunnen. Har du tid?",
    // fortell/forklar
    "Fortell meg hvorfor bygget feiler, i bakgrunnen", "forklar hvordan det virker i bakgrunnen", "Fortell Kari hva som har skjedd, i bakgrunnen",
    "Forklar meg feilen i bakgrunnen", "kan du forklare om du kjører noe i bakgrunnen",
    // direkte spørsmål uten spørsmålstegn
    "Sjekk loggen, hvor mye har jeg brukt i bakgrunnen", "Finn ut, hva er status i bakgrunnen", "sjå på det, kva skjer i bakgrunnen",
    // «gjør/spør + den/det noe»
    "gjør noen noe i bakgrunnen", "gjer den noko i bakgrunnen",
    // setninger om det som skjer i bakgrunnen
    "Sjekk hva du gjør i bakgrunnen", "Se hva du driver med i bakgrunnen", "Start en jobb, den i bakgrunnen har stoppet",
    "Jobb i bakgrunnen er treg", "Test i bakgrunnen pågår fortsatt",
    "Stopp jobbene i bakgrunnen", "Sjekk jobbane i bakgrunnen",
    // bestemt entall/flertall og tilstand, også nynorsk
    "Sjå kva som køyrer i bakgrunnen", "Ikkje start noko i bakgrunnen", "sjå ikkje på e-posten i bakgrunnen", "kva jobbar du med i bakgrunnen",
    // nektende høflighet om å gjøre/kjøre noe
    "kan du ikke kjøre det i bakgrunnen", "kan du ikke ta det i bakgrunnen",
    // bestillingen står i en annen setning enn frasen, og frasen er en beskrivelse
    "Se på bildet. Personen i bakgrunnen ser sur ut.", "Se på bildet\nPersonen i bakgrunnen ser sur ut", "Det ligger noe i bakgrunnen. Slett det.",
    "Sjekk loggen i bakgrunnen\nhvor mye har jeg brukt", "Slett filen. Bildet med hunden i bakgrunnen.", "kan du gjøre noe i bakgrunnen?",
    "Se på bildet hvem er personen i bakgrunnen", "Sjekk\nhvor mye har jeg brukt i bakgrunnen", "kjør i bakgrunnen, takk",
    "Jeg skal i møte. Hva kjører i bakgrunnen", "Når du har tid, sjekk e-posten i bakgrunnen"
  ])("aldri jobb: «%s»", (text) => {
    expect(isJob(text), text).toBe(false);
  });

  it.each([
    "Oppdater oppgavene i bakgrunnen", "Kan du oppdatere oppgavene i bakgrunnen", "Sorter prosessene i bakgrunnen", "gå gjennom oppgavene i bakgrunnen",
    "Greit, sjekk e-posten i bakgrunnen", "Supert, sjekk e-posten i bakgrunnen", "Du, sjekk e-posten i bakgrunnen", "Ok du, sjekk e-posten i bakgrunnen",
    "God morgen, sjekk e-posten i bakgrunnen", "Nei, sjekk heller kalenderen i bakgrunnen",
    "Kan du ikke sjekke e-posten i bakgrunnen?", "kan du ikke sjekke e-posten i bakgrunnen", "Kan du ikke gjøre det i bakgrunnen?",
    "Sjekk e-posten i bakgrunnen, er du snill?", "Sjekk e-posten i bakgrunnen, kan du det?", "Sjekk denne:\nFra: noen@example.com\n\nHei, kan du list åpne PR-er i bakgrunnen?",
    "beregn hvor lang tid tar det\ndit i bakgrunnen", "Finn ut hvor er nøklene, i bakgrunnen", "Kan du sjekke e-posten i bakgrunnen? Går det greit?",
    "Jeg skal i møte. Sjekk e-posten, i bakgrunnen", "Jeg skal i møte.\nSjekk e-posten i bakgrunnen.", "jeg skal i møte. sjekk e-posten i bakgrunnen", "Hva skjedde? Sjekk loggen i bakgrunnen.",
    "Jeg skal i møte\nsjekk e-posten i bakgrunnen", "sjekk e-posten\ni bakgrunnen", "Sjekk i bakgrunnen. Alle e-postene fra i går.", "Sjekk i bakgrunnen. Takk. Alle e-postene fra i går.",
    "Vær så snill, sjekk e-posten i bakgrunnen",
    "Sjekk e-posten. I bakgrunnen, takk.", "Sjekk e-posten. Gjør det i bakgrunnen.", "Sjekk e-posten. Jeg vil gjerne ha det i bakgrunnen.", "I bakgrunnen. Sjekk e-posten.",
    "sjekk møtet kl. 12 i bakgrunnen", "sjekk bl.a. møtet i bakgrunnen", "Hent saken til hr. Hansen i bakgrunnen",
    "Feilsøk bygget i bakgrunnen", "Evaluer tilbudene i bakgrunnen", "Eksporter regnskapet i bakgrunnen",
    "Sjå gjennom e-posten i bakgrunnen", "Gjer det i bakgrunnen", "Kan du sjå på det i bakgrunnen?"
  ])("tydelig bestilling: «%s»", (text) => {
    expect(isJob(text), text).toBe(true);
  });

  it("er rask også nær taket med mange setninger, forkortelser og spørsmålstegn", () => {
    for (const text of [
      `${"kl. ".repeat(480)}sjekk i bakgrunnen`, `${"a. b. ".repeat(320)}sjekk e-posten i bakgrunnen`, `sjekk ${"? ".repeat(900)}x i bakgrunnen`, `sjekk i bakgrunnen ${"?".repeat(1_900)}x`, `i bakgrunnen${" takk".repeat(380)} x`,
      `${"a\n".repeat(900)}sjekk e-posten i bakgrunnen`, `${"sjekk\n".repeat(300)}i bakgrunnen`, `${"sjekk. ".repeat(270)}i bakgrunnen`
    ]) {
      expect(text.length).toBeLessThanOrEqual(FAST_ROUTE_MAX_CHARS);
      const started = performance.now();
      fastRoute(text);
      expect(performance.now() - started, text.slice(0, 40)).toBeLessThan(100);
    }
  });

  // Det som gjelder hele meldingen regnes én gang, ikke pr setning (før: ca. 100 ms synkront på den første). Tegnet «–» gjør at strengen ikke lagres som ren ASCII, og da koster regexene mer.
  it.each([
    ["ikke-ASCII tegn først", `– ${"kan du ".repeat(171)}\n${"se\n".repeat(259)}i bakgrunnen, kan du?`],
    ["uten tegnet", `${"kan du ".repeat(171)}\n${"se\n".repeat(259)}i bakgrunnen, kan du?`],
    ["punktliste", `– ${"kan du ".repeat(100)}\n${"– se\n".repeat(200)}i bakgrunnen, kan du?`]
  ])("mange korte linjer og et høflig spørsmål til slutt er fortsatt raskt (%s)", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(FAST_ROUTE_MAX_CHARS);
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      fastRoute(text);
      best = Math.min(best, performance.now() - started);
    }
    expect(best).toBeLessThan(40);
    expect(isJob(text), "hele vurderingen kjøres (ingen tidlig utgang)").toBe(true);
  });

  // Differensialtest mot regelen på hovedgrenen før denne pakken (frosset kopi): hurtigbanen gir aldri en jobb der den gamle regelen ikke ga den.
  it("gir aldri en jobb der forrige regel ikke ga den (kryssprodukt av åpninger, verb, objekter, frasen og tillegg)", () => {
    const before = (input: string): boolean => {
      if (input.length > 2000) return false;
      const text = input.trim();
      if (text.length < 15 || !/\bi bakgrunnen\b|^(?:bakgrunnsjobb|deleger)\s*:/i.test(text) || /^(?:hvorfor|hvordan|hvem|når|hva er|er det|er den|er jobben|kjører)\b/i.test(text)) return false;
      return text.replace(/^\s*(?:bakgrunnsjobb|deleger)\s*:\s*/i, "").trim().length >= 10;
    };
    const openings = ["", "ok, ", "Du, ", "kan du ", "kan du ikke ", "Hva er ", "Hvorfor ", "Når ", "er det ", "Kjører ", "Jeg skal i møte. ", "Hva er det? ", "bakgrunnsjobb: ", "vær så snill og "];
    const verbs = ["sjekk", "sjekke", "oppdater", "gjør", "Sjå", "fortell meg", "gi meg en liste over", "vis", ""];
    const objects = ["e-posten", "det", "oppgavene", "den noe", "hva som skjedde"];
    const tails = [" i bakgrunnen", " i bakgrunnen?", " i bakgrunnen, takk.", " i bakgrunnen feilet", ". I bakgrunnen.", ". Gjør det i bakgrunnen."];
    let jobs = 0;
    let none = 0;
    const violations: string[] = [];
    for (const opening of openings) for (const verb of verbs) for (const object of objects) for (const tail of tails) {
      const text = `${opening}${verb} ${object}${tail}`;
      if (!isJob(text)) { none += 1; continue; }
      jobs += 1;
      if (!before(text)) violations.push(text);
    }
    expect(violations.slice(0, 10), `${violations.length} brudd`).toEqual([]);
    expect(jobs).toBeGreaterThan(500);
    expect(none).toBeGreaterThan(500);
  });
});

// WP-C4: «hva har du hjulpet meg med» går til Value Center (kun tall fra tabellene, aldri LLM-gjetting). Hele meldingen må være spørsmålet (ankret).
describe("fastRoute: value_report (WP-C4)", () => {
  it("gjenkjenner verdi- og bruksspørsmål", () => {
    for (const text of [
      "hva har du hjulpet meg med", "Hva har du hjulpet meg med?", "hva har du hjulpet meg med denne uken", "hva har du gjort for meg hittil", "hva har du levert så langt?",
      "verdi", "Verdi?", "verdirapport", "verdi-rapport", "verdisenter", "value center", "valuecenter", "bruk", "Bruk!", "bruksstatistikk", "bruksmetrikk", "min bruk", "hvor mye bruker jeg deg", "hvor nyttig er du"
    ]) {
      expect(fastRoute(text), text).toEqual({ kind: "value_report" });
    }
  });
  it("er presis: setninger som bare nevner ordene går IKKE hit (de går til den intelligente banen)", () => {
    for (const text of [
      "hva er verdien av huset mitt", "verdi av bilen min", "verdien", "bruk av tid i uka", "bruk Google til å finne en restaurant", "hva er bruk av komma", "min bruk av strøm",
      "hva har du hjulpet Ola med", "hva har du gjort for meg i går kveld på kalenderen", "hvor mye bruker bilen", "hvor nyttig er en sparkesykkel", "value center for Acme AS", "hei"
    ]) {
      expect(fastRoute(text)?.kind, text).not.toBe("value_report");
    }
  });
  it("de eldre intensjonene er uberørt av den nye (kostnad, ytelse, diagnose, hjelp)", () => {
    expect(fastRoute("hva koster du")).toEqual({ kind: "cost_report" });
    expect(fastRoute("hvor mye har jeg brukt")).toEqual({ kind: "cost_report" });
    expect(fastRoute("hvor bra yter du")).toEqual({ kind: "slo_report" });
    expect(fastRoute("hva er galt med deg")).toEqual({ kind: "self_diagnosis" });
    expect(fastRoute("hjelp")).toEqual({ kind: "help" });
    expect(fastRoute("status")).toEqual({ kind: "system_status" });
  });
  it("hurtigbanen leser KUN rapporten: ingen parametre eller fritekst bæres med videre", () => {
    expect(Object.keys(fastRoute("hva har du hjulpet meg med") ?? {})).toEqual(["kind"]);
  });
});

// D-449 (Q-50, gjennomgang nr. 4): hurtigbanen vurderes som om eieren hadde skrevet forespørselen UTEN delegeringsfrasen; ALLE rimelige fjerninger returneres og den strengeste vinner.
describe("delegationRequestVariants (D-449)", () => {
  it("returnerer meldingen slik den står og hver fjerning av frasen/prefikset - uten duplikater og uten tomme varianter", () => {
    expect(delegationRequestVariants("list åpne PR-er i bakgrunnen")).toEqual(["list åpne PR-er i bakgrunnen", "list åpne PR-er"]);
    expect(delegationRequestVariants("Bakgrunnsjobb: sammenstill priser fra e-postene mine")).toEqual(["Bakgrunnsjobb: sammenstill priser fra e-postene mine", "sammenstill priser fra e-postene mine"]);
    expect(delegationRequestVariants("deleger:   sjekk kalenderen min neste uke")).toContain("sjekk kalenderen min neste uke");
    expect(delegationRequestVariants("   ")).toEqual([]);
    expect(delegationRequestVariants("i bakgrunnen")).toEqual(["i bakgrunnen"]);
  });

  it("frasen midt i en setning: variantene bevarer ordene på hver side slik chatten ville sett dem (ingen sammenslåing av «bruk» og «bare»)", () => {
    const variants = delegationRequestVariants("Sjekk e-posten min, og bruk i bakgrunnen bare lokale modeller");
    expect(variants).toContain("Sjekk e-posten min, og bruk bare lokale modeller");
    expect(variants.every((v) => !/\bi bakgrunnen\b/i.test(v) || v === "Sjekk e-posten min, og bruk i bakgrunnen bare lokale modeller")).toBe(true);
  });

  it("linjeskift: én variant beholder linjeskiftet (et mønster med `.*` treffer ikke på tvers av linjer), en annen slår alt mellomrom sammen", () => {
    const variants = delegationRequestVariants("hvor lang tid tar det\ndit i bakgrunnen");
    expect(variants).toContain("hvor lang tid tar det\ndit");
    const mid = delegationRequestVariants("hvor lang tid tar det i bakgrunnen\ndit");
    expect(mid).toContain("hvor lang tid tar det\ndit");
    expect(mid).toContain("hvor lang tid tar det dit");
  });

  it("tegn mellom frasen og resten (komma, punktum, spørsmålstegn, tab, versaler) gir varianter uten frasen; ingen variant er selv en bestilling", () => {
    for (const text of [
      "hent åpne PR-er i bakgrunnen.", "Kan du hente åpne PR-er i bakgrunnen?", "hent åpne PR-er\ti bakgrunnen", "hent åpne PR-er I BAKGRUNNEN", "I bakgrunnen, hent åpne PR-er",
      "Bakgrunnsjobb: list åpne PR-er", "hent åpne PR-er i bakgrunnen og i bakgrunnen igjen"
    ]) {
      expect(fastRoute(text)?.kind, text).toBe("delegate_background");
      const variants = delegationRequestVariants(text);
      expect(variants[0], text).toBe(text);
      for (const variant of variants.slice(1)) {
        expect(variant, text).not.toMatch(/\bi bakgrunnen\b/i);
        expect(fastRoute(variant)?.kind, `${text} → ${variant}`).not.toBe("delegate_background");
      }
      expect(variants.length, text).toBeGreaterThan(1);
    }
  });
});

// L4 (gjennomgang av PR #312): «verdi» + 32 000 mellomrom + «x» blokkerte hendelsesløkken i 2,5 s (O(n²) i `\s*[?!.]*\s*$`), også de eldre mønstrene (`kostnad` 1,9 s). Forsvaret gjelder HELE klassen: lengdetak + mellomrom-normalisering ved inngangen.
describe("fastRoute: fiendtlig inndata - tidsbudsjett og uendret atferd for normale meldinger (L4)", () => {
  /** ÉN gyldig kommando per mønster. Testen under krever at HVERT eksporterte mønster treffes av minst én av dem, så et nytt mønster uten fiendtlig dekning feiler her. */
  const STEMS: ReadonlyArray<readonly [string, string]> = [
    ["status", "system_status"], ["hva er galt med deg", "self_diagnosis"], ["hvor bra yter du", "slo_report"], ["hvordan utvikler du deg", "evolution_report"],
    ["hva koster du", "cost_report"], ["hvor mye har du kostet", "cost_report"], ["kostnad", "cost_report"], ["hva har du hjulpet meg med", "value_report"], ["verdi", "value_report"], ["bruk", "value_report"],
    ["jobbstatus task-123", "task_status"], ["opprett jobb: skriv rapport", "create_task"], ["avbryt jobb task-9", "cancel_task"], ["hjelp", "help"], ["skru på lyset", "home_light"],
    ["deleger: sjekk kalenderen min neste uke", "delegate_background"], ["sjekk e-posten min i bakgrunnen", "delegate_background"],
    ["ny samtale", "new_conversation"]
  ];
  const BUDGET_MS = 100;
  const timed = (input: string): number => {
    const started = performance.now();
    fastRoute(input);
    return performance.now() - started;
  };

  it("stammene dekker ALLE hurtigbanemønstrene (et nytt mønster uten dekning feiler her) og gir riktig intensjon", () => {
    expect(FAST_ROUTE_PATTERNS.length).toBeGreaterThanOrEqual(10);
    for (const pattern of FAST_ROUTE_PATTERNS) expect(STEMS.some(([stem]) => pattern.test(stem)), String(pattern)).toBe(true);
    for (const [stem, kind] of STEMS) expect(fastRoute(stem)?.kind, stem).toBe(kind);
  });

  it("alle mønstre × fiendtlige mellomromsløp (32 000 tegn av hvert slag + et tegn som ikke passer) svarer under 100 ms", () => {
    const fillers: ReadonlyArray<readonly [string, string]> = [
      ["mellomrom", " ".repeat(32_000)], ["tabulator", "\t".repeat(32_000)], ["NBSP", "\u00a0".repeat(32_000)], ["linjeskift", "\n".repeat(32_000)],
      ["blandet", " \t\n\u00a0".repeat(8_000)], ["tegnsetting+mellomrom", " ?".repeat(16_000)], ["utropstegn", "!".repeat(32_000)], ["punktum+mellomrom", ". ".repeat(16_000)]
    ];
    const worst: string[] = [];
    outer: for (const [stem] of STEMS) {
      for (const [name, filler] of fillers) {
        for (const input of [`${stem}${filler}x`, `${filler}${stem}${filler}x`, `${stem}${filler}`]) {
          const ms = timed(input);
          if (ms > BUDGET_MS) worst.push(`${stem} + ${name}: ${ms.toFixed(0)} ms`);
          if (worst.length >= 3) break outer; // uten rettelsen tar hvert slikt kall sekunder: stopp tidlig i stedet for å vente i minutter
        }
      }
    }
    expect(worst).toEqual([]);
  });

  it("også innenfor lengdetaket (≈ 1 990 tegn mellomrom) er hvert mønster lineært: under 100 ms", () => {
    const near = " ".repeat(FAST_ROUTE_MAX_CHARS - 40);
    for (const [stem] of STEMS) {
      for (const input of [`${stem}${near}x`, `${stem}${near}\n?`, `${stem} ${" ?".repeat(900)}x`]) expect(timed(input), stem).toBeLessThan(BUDGET_MS);
    }
  });

  it("andre fiendtlige former: lange tegnsetningsløp, lange ord og dypt nøstede parenteser er også raske", () => {
    for (const input of ["verdi" + "?".repeat(30_000) + "x", "a".repeat(100_000), "opprett jobb: " + "a ".repeat(40_000), ("(".repeat(10_000)) + "status", "hvor mye har du kostet " + "ord ".repeat(20_000) + "\nx", "deleger:" + " ".repeat(30_000) + "x"]) {
      expect(timed(input), input.slice(0, 30)).toBeLessThan(BUDGET_MS);
    }
  });

  it("meldinger over 2 000 tegn er aldri hurtigkommandoer (de går til den intelligente banen); nøyaktig 2 000 tegn kan fortsatt være det", () => {
    expect(FAST_ROUTE_MAX_CHARS).toBe(2000);
    expect(fastRoute("status" + " ".repeat(2000))).toBeNull();
    expect(fastRoute("opprett jobb: " + "a".repeat(2000))).toBeNull();
    expect(fastRoute("deleger: " + "undersøk ".repeat(300))).toBeNull();
    expect(fastRoute("status" + " ".repeat(FAST_ROUTE_MAX_CHARS - "status".length))).toEqual({ kind: "system_status" });
    expect(fastRoute(" ".repeat(FAST_ROUTE_MAX_CHARS - 6) + "status")).toEqual({ kind: "system_status" });
    for (const v of [undefined, null, 42, {}] as unknown[]) expect(fastRoute(v as string)).toBeNull();
  });

  it("normale meldinger oppfører seg som før: ankrene, linjeskift-regelen og de eksisterende kommandoene er uendret", () => {
    // flere mellomrom/tabulatorer mellom ordene gjenkjennes nå (kollapset til ett), med samme intensjon
    expect(fastRoute("hva  er   galt\tmed deg")).toEqual({ kind: "self_diagnosis" });
    expect(fastRoute("  hva har du   hjulpet meg med  ?  ")).toEqual({ kind: "value_report" });
    expect(fastRoute("jobbstatus   task-123  ")).toEqual({ kind: "task_status", task_id: "task-123" });
    expect(fastRoute("opprett jobb:  skriv rapport")).toEqual({ kind: "create_task", goal: "skriv rapport" });
    // et linjeskift er fortsatt et linjeskift: `.` krysser det ikke, og en kommando etterfulgt av en ny linje med tekst er ikke en kommando
    expect(fastRoute("opprett jobb: A\nB")).toBeNull();
    expect(fastRoute("hva koster du\nsiste måned")).toBeNull();
    expect(fastRoute("verdi\n\n\nfor huset")).toBeNull();
    expect(fastRoute("status\n")).toEqual({ kind: "system_status" });
    // setninger som bare nevner ordene går fortsatt ikke hit
    for (const text of ["verdi av bilen min", "bruk av tid i uka", "hva er verdien av huset mitt", "status på livet"]) expect(fastRoute(text), text).toBeNull();
  });

  it("hjelpefunksjonen som kjøres etter en delegering (`delegationRequestVariants`) er også rask på en melding nær taket med et langt mellomromsløp", () => {
    for (const gap of [" ", "\t", "\n", "\u00a0"]) {
      const msg = `sjekk kalenderen${gap.repeat(1_900)}x i bakgrunnen${gap.repeat(30)}y`;
      expect(msg.length).toBeLessThanOrEqual(FAST_ROUTE_MAX_CHARS);
      expect(fastRoute(msg)?.kind).toBe("delegate_background");
      const started = performance.now();
      const variants = delegationRequestVariants(msg);
      expect(performance.now() - started).toBeLessThan(BUDGET_MS);
      expect(variants[0]).toBe(msg);
    }
  });

  it("delegering leser den OPPRINNELIGE teksten ordrett (D-449): flere mellomrom og linjeskift i prompten bevares", () => {
    const prompt = "undersøk   i bakgrunnen\n\nstatus på GitHub-sakene mine,   og gi meg en kort rapport";
    expect(fastRoute(prompt)).toEqual({ kind: "delegate_background", prompt });
    expect(fastRoute("deleger:   sjekk  kalenderen   min neste uke")).toEqual({ kind: "delegate_background", prompt: "sjekk  kalenderen   min neste uke" });
  });
});

describe("talt bestilling til bakgrunnsjobb hurtigrutes bare når den står ytterst i setningen", () => {
  it.each([
    "undersøk sakene i prosjektene i bakgrunnen",
    "undersøk sakene i prosjektene i bakgrunnen takk",
    "ok Jarvis, kan du i bakgrunnen samle status",
    "i bakgrunnen samle status fra prosjektene",
    "Deleger: samle status fra prosjektene",
    "bakgrunnsjobb: samle status fra prosjektene"
  ])("ytterst (etter fyllord) eller med prefiks: «%s»", (text) => {
    expect(spokenDelegationAtEdge(text)).toBe(true);
  });

  it.each([
    "det går musikk i bakgrunnen mens vi spiser",
    "vi hørte noe i bakgrunnen i går",
    "takk for at den kjører i bakgrunnen hele tiden"
  ])("midt i setningen: «%s»", (text) => {
    expect(spokenDelegationAtEdge(text)).toBe(false);
  });
});
