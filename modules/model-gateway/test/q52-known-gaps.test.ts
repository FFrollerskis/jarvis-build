import { describe, expect, it } from "vitest";
import { classifyContentSensitivity } from "../src/content-sensitivity.ts";
import { COMBINED_PATTERNS } from "../src/health-debt-patterns.ts";

/**
 * Q-52 (funnet av den uavhengige gjennomgangen av Q-50, målt 2026-10-08): sensitivitetsklassifiseringen er STIKKORDSBASERT, og ordforrådet var smalt - «økonomi/helse forblir lokale» gjelder bare for ordene mønstrene
 * faktisk kjenner. Chatten (D-378) og bakgrunnsjobber på skyruten (D-449) bruker samme klassifisering.
 *
 * Q-52 A (D-450, Tobias 2026-10-09: «Ja til alle Q»): mønstrene er utvidet med de bestemte formene av ord som allerede ble fanget og med de entydige helse-/økonomiordene (de 35 ordene som tidligere var `it.fails` her
 * er nå vanlige tester). De TVETYDIGE ordene - skatt, konto, penger, økonomi, operasjon, behandling og programvare-«abort» - er BEVISST ikke gjort sensitive ennå («ta de tvetydige først etter at du har sett hvor
 * ofte de treffer»): de telles bare (`ambiguous_terms`, logget som `q52_ambiguous_terms`). Å gjøre dem sensitive er et eget valg og krever at disse testene endres bevisst.
 *
 * Fortsatt gjelder: dette er ordgjenkjenning, ikke en garanti. Ord som ikke står her (og omskrivinger) fanges ikke.
 */
const classify = (word: string) => classifyContentSensitivity({ texts: [`jeg må snakke om ${word} i dag`] });

describe("Q-52: det som alltid har blitt fanget fortsatt fanges", () => {
  for (const word of ["legetime", "fastlege", "lege", "kreft", "sykehuset", "diagnosen", "medisinen", "resepten", "depresjonen", "sykemeldingen", "lønnen", "lånet", "gjelden", "saldoen", "formuen", "inntekten"]) {
    it(`«${word}» → SECRET_RESTRICTED`, () => {
      expect(classify(word).sensitivity).toBe("SECRET_RESTRICTED");
    });
  }
});

describe("Q-52 A (D-450): utvidet ordforråd - fanges nå som SECRET_RESTRICTED", () => {
  // Bestemte former av ord som fanges i ubestemt form («lege» fanges, «legen» fanget ikke).
  const definiteForms = ["legen", "fastlegen", "legetimen", "kreften", "blodtrykket", "legene", "legens"];
  // Fanget i INGEN form før (målt av gjennomgang nr. 2 av Q-50).
  const healthNew = ["gravid", "HIV", "sykmeldt", "svangerskap", "kolonoskopi", "helse", "helsen", "helseproblemer", "ADHD", "psykiater", "tannlege", "tannlegen", "terapi", "terapien", "terapeut", "migrene", "kolesterol", "insulin", "kjemoterapi", "antidepressiva", "covid", "covid-19", "sykmelding"];
  const financeNew = ["kontoutskrift", "kontoutskriften", "pensjon", "pensjonen", "aksjer", "aksjene", "aksjefond", "aksjekursen", "bankkonto", "bankkontoen", "kredittkortet", "inkasso", "inkassokravet"];
  for (const word of [...definiteForms, ...healthNew, ...financeNew]) {
    it(`«${word}» → SECRET_RESTRICTED`, () => {
      expect(classify(word).sensitivity).toBe("SECRET_RESTRICTED");
    });
  }

  it("«PIN-koden er 4321» (bankkode uten kjent hemmelighetsformat) → SECRET_RESTRICTED med årsak text:secret", () => {
    const decision = classify("PIN-koden er 4321");
    expect(decision.sensitivity).toBe("SECRET_RESTRICTED");
    expect(decision.reasons).toContain("text:secret");
  });

  it("BankID-kode og engangskode er også hemmeligheter", () => {
    for (const phrase of ["BankID-koden min er 123456", "engangskoden fra banken er 998877", "pinkoden"]) {
      expect(classifyContentSensitivity({ texts: [phrase] }).reasons, phrase).toContain("text:secret");
    }
  });
});

describe("Q-52 A (D-450): ord som IKKE skal låse noe (falske treff i Jarvis' egen hverdag)", () => {
  const harmless = [
    "gjelder", "gjeldende", "aksjeselskap", "aksjon", "bicycle", "legenden", "legende", "helsesjekk", "helsestatus", "systemhelse", "helsa",
    "terapien er utenfor", "hivkontroll", "archive", "abortcontroller", "AbortController", "behandlingstid"
  ];
  for (const word of harmless) {
    // «terapien er utenfor» ER et helseord (terapi) - tas ut av listen under; resten må forbli uskyldige.
    if (word.startsWith("terapien")) continue;
    it(`«${word}» → ikke SECRET_RESTRICTED`, () => {
      expect(classify(word).sensitivity, word).not.toBe("SECRET_RESTRICTED");
    });
  }

  it("«leger» som verb-lignende ord («legger») gir ikke treff, men «legene» gjør", () => {
    expect(classify("han legger fra seg boka").sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(classify("legene sa det").sensitivity).toBe("SECRET_RESTRICTED");
  });
});

describe("Q-52 A (D-450): de tvetydige ordene er BEVISST ikke sensitive - men telles", () => {
  const ambiguous: Array<[string, string]> = [
    ["skatten", "skatt"], ["skatt", "skatt"], ["kontoen", "konto"], ["pengene", "penger"], ["økonomien", "økonomi"], ["operasjon", "operasjon"], ["behandling", "behandling"], ["behandlingen", "behandling"]
  ];
  for (const [word, key] of ambiguous) {
    it(`«${word}» låser ikke noe (PUBLIC), men rapporteres som «${key}»`, () => {
      const decision = classify(word);
      expect(decision.sensitivity, word).toBe("PUBLIC_OR_LOW_SENSITIVITY");
      expect(decision.ambiguous_terms, word).toContain(key);
    });
  }

  it("rapporterer kun nøkler, aldri tekst, og kun når et tvetydig ord forekommer", () => {
    expect(classifyContentSensitivity({ texts: ["hei, hva skjer"] }).ambiguous_terms).toBeUndefined();
    const decision = classifyContentSensitivity({ texts: ["jeg lurer på skatten og kontoen min"] });
    expect(decision.ambiguous_terms?.sort()).toEqual(["konto", "skatt"]);
    expect(JSON.stringify(decision)).not.toContain("lurer");
  });

  it("et tvetydig ord sammen med et sterkt ord gir fortsatt SECRET_RESTRICTED (det sterke vinner)", () => {
    const decision = classifyContentSensitivity({ texts: ["kontoen min har lav saldo"] });
    expect(decision.sensitivity).toBe("SECRET_RESTRICTED");
    expect(decision.ambiguous_terms).toContain("konto");
  });
});

describe("Gjennomgang av WP-A (D-451): Jarvis' egen driftsprat om «helse» er ikke helse", () => {
  const technical = [
    "hvordan er helsen til systemet?", "helse-endepunktet svarer ikke", "connector-helse for github", "kjør helse-sjekken nå", "provider-helse er svekket", "api-helsen ser ok ut",
    "helsetilstanden til connectoren", "helsen for tjenesten er god", "Tilkoblingsproblemer: github svekket, vercel nede.", "systemhelse og helsestatus", "helsen i nettverket"
  ];
  for (const phrase of technical) {
    it(`«${phrase}» → ikke SECRET_RESTRICTED`, () => {
      expect(classifyContentSensitivity({ texts: [phrase] }).sensitivity, phrase).not.toBe("SECRET_RESTRICTED");
    });
  }

  it("«hiv» med små bokstaver er verbet «å hive» («hiv inn en PR»); «HIV» og faste uttrykk er helse", () => {
    for (const phrase of ["hiv inn en PR i main", "Hiv den over til meg", "hiv det i søpla"]) {
      expect(classifyContentSensitivity({ texts: [phrase] }).sensitivity, phrase).not.toBe("SECRET_RESTRICTED");
    }
    for (const phrase of ["HIV", "jeg har HIV", "jeg har hiv", "hiv-positiv", "hivtest i morgen", "testet positivt på hiv", "smittet av hiv"]) {
      expect(classifyContentSensitivity({ texts: [phrase] }).sensitivity, phrase).toBe("SECRET_RESTRICTED");
    }
  });

  it("personlig bruk av «helse» og bestemte former av angst/diabetes fanges fortsatt", () => {
    for (const phrase of ["helsen min er dårlig", "dårlig helse", "jeg bekymrer meg for helsen", "helseproblemer i familien", "angsten tok meg", "angstanfall i natt", "diabetesen min", "diabetes"]) {
      expect(classifyContentSensitivity({ texts: [phrase] }).sensitivity, phrase).toBe("SECRET_RESTRICTED");
    }
  });

  it("unntaket for teknisk bruk kan ikke skjule en ekte helseomtale i samme melding (mellomrom gir ikke unntak; kun «helsen til <teknisk objekt>»)", () => {
    for (const phrase of [
      "jeg jobber på serveren helsen min er dårlig",
      "systemet er bra, men helsen min er dårlig",
      "connector helsen min er dårlig",
      "helse-endepunktet er ok, og jeg har ADHD",
      "helsen til legen min er ikke bra"
    ]) {
      expect(classifyContentSensitivity({ texts: [phrase] }).sensitivity, phrase).toBe("SECRET_RESTRICTED");
    }
  });
});

describe("gjennomgang av WP-A (D-451): klassifiseringen er lineær på lange, fiendtlige tekster", () => {
  const timed = (text: string, label: string): void => {
    const started = Date.now();
    classifyContentSensitivity({ texts: [text] });
    expect(Date.now() - started, label).toBeLessThan(1500);
  };

  it("500 KB med gjentatte teknisk-helse-, HIV- og bindestrekmønstre klassifiseres på under 1,5 sekunder hver (ingen kvadratisk/katastrofal backtracking)", () => {
    for (const unit of ["system", "systemhelse ", "helse-", "helsen til ", "tilkobling-helse", "lege-", "a.b.", "hiv ", "har ", "connector-helse helse-sjekk helsen til systemet "]) {
      timed(unit.repeat(Math.ceil(500_000 / unit.length)), unit);
    }
  });

  it("WP-SENS1: 500 KB med lange ord, tallrekker og gjentatte innganger til helse-/gjeldsmønstrene er også lineære", () => {
    // «a», «1» og «1.» er enkeltstående ord/tall: et `[a-zæøå]*`- eller `\d+`-mønster uten lookbehind blir kvadratisk på dem.
    for (const unit of [
      "a", "å", "1", "1 ", "1.", "medisin", "betennelse", "skylder ", "skylder a b c d ", "owe 1 000 ", "jeg tar ", "tar 1 mg ", "1 mg ", "sprøyte ", "ta sprøytene ", "på Ullevål ", "på Haukeland time ",
      "fra Aker ", "har MS ", "MS-en min ", "fikk påvist en ", "jeg er veldig ", "mamma er diagnostisert ", "vondt i ", "har hodepine ", "klarer ikke ", "ikke råd til ", "henvisning til ", "lagt inn på ",
      "kreft", "sykdom ", "infeksjon", "operasjon ", "jeg har brukket ", "ta livet ", "jeg skal ha ", "keep up with ", "banken krever ", "jeg er helt ", "kjempe", "har kul i "
    ]) {
      timed(unit.repeat(Math.ceil(500_000 / unit.length)), unit);
    }
  });

  it("WP-SENS1: lange tomrom og lange løp rett etter et utløsende ord er lineære", () => {
    timed(`skylder${" ".repeat(500_000)}5`, "tomrom etter skylder");
    timed(`tar ${"1".repeat(500_000)}`, "tallrekke etter tar");
    timed(`tar ${"1.".repeat(250_000)}`, "tall med punktum etter tar");
    timed(`på ${"a".repeat(500_000)}`, "langt ord etter på");
    timed(`owe ${"x ".repeat(250_000)}`, "mange ord etter owe");
  });

  it("WP-SENS1 fiksrunde 1: gjentatte innganger til de nye mønstrene er lineære ved både 100 000 og 400 000 tegn", () => {
    const units = [
      "Jeg har hatt ", "fikk påvist mye ", "Jeg fikk positiv ", "testen min var ", "operasjon på ", "mistet barnet ", "lost the ", "tok abort ", "tar noe ", "det er ikke ", "sovepille ", "møtet var en ",
      "bruker insomnia ", "Insomnia ", "Jeg har ms ", "Jeg går på dps ", "skylder Ola ", "behind on ", "ligger etter med ", "Jeg kan ikke betale ", "I am so broke ", "filed for ", "banken avslo ", "wages are ", "feil "
    ];
    for (const length of [100_000, 400_000]) {
      for (const unit of units) timed(unit.repeat(Math.ceil(length / unit.length)), `${unit}×${length}`);
    }
  });

  it("WP-SENS1 fiksrunde 1: et langt sammenhengende løp rett etter en inngang er lineært ved både 100 000 og 400 000 tegn", () => {
    const heads = ["Jeg har time på ", "Jeg går på ", "Jeg har en ", "tok ", "behind on ", "fikk påvist ", "fikk påvist spor av ", "skylder Ola ", "my i have a ", "filed for ", "var en ", "rene "];
    for (const length of [100_000, 400_000]) {
      for (const head of heads) {
        timed(head + "a".repeat(length), `${head}+a×${length}`);
        timed(head + "feil".repeat(length / 4), `${head}+feil×${length}`);
      }
    }
  });

  it("WP-SENS1: hvert sammensatte mønster er under V8s grense på 20 KB (over den prøves det uten forhåndsfiltrering på hver tegnposisjon)", () => {
    for (const pattern of COMBINED_PATTERNS) expect(pattern.source.length, pattern.source.slice(0, 80)).toBeLessThan(20_000);
  });

  it("WP-SENS1 fiksrunde 2: lange tomrom og løp etter «fikk påvist», «sovepille», «dårlig råd fra» og «the» er lineære", () => {
    const heads = [
      "fikk påvist ", "fikk påvist en ", "fikk påvist mye ", "fikk påvist at ", "fikk påvist problemer med ", "fikk påvist problemer med å ", "fikk påvist problemer med det ", "fikk påvist problemer i venstre ",
      "fikk påvist avvik på MR ", "fikk påvist asbestholdige ", "fikk påvist skade på ", "sovepille av en ", "Møtet i går er ", "Møtet virker som ", "jeg har dårlig råd fra ", "jeg har dårlig råd fra i ",
      "owe the ", "owe them the 2024 ", "Jeg er vorte ", "Han vart testa "
    ];
    for (const head of heads) {
      timed(head + " ".repeat(400_000), `${head}+tomrom`);
      timed(head + "a".repeat(400_000), `${head}+a`);
      timed(head + "feil ".repeat(80_000), `${head}+feil`);
      // bindestreker gir mange «ordstarter» i «at»-vinduet
      timed(head + "a-".repeat(200_000), `${head}+a-`);
      timed(head.repeat(Math.ceil(400_000 / head.length)), `${head}×`);
    }
  });

  it("WP-SENS1 fiksrunde 3: tallrekker med tusenskille, «skade på» + gjenstand og linjeskift etter «rent» er lineære", () => {
    const heads = [
      "skylder advokaten i denne saken ", "skylder 1 000 ", "fikk påvist skade på bilen ", "fikk påvist skade på bilen på venstre ", "fikk påvist en typefeil i ", "behind on my rent ", "jeg har dårlig råd fra en ",
      "fikk påvist at vi "
    ];
    for (const head of heads) {
      timed(head + "000 ".repeat(100_000), `${head}+000`);
      timed(head + "1 000 ".repeat(80_000), `${head}+1 000`);
      timed(head + " ".repeat(400_000), `${head}+tomrom`);
      timed(head + "\n".repeat(400_000), `${head}+linjeskift`);
      timed(head.repeat(Math.ceil(400_000 / head.length)), `${head}×`);
    }
  });

  it("WP-SENS1 fiksrunde 4: nivåbetegnelser, nynorske verb og kroppsord og etterslepsord er lineære", () => {
    const heads = [
      "fikk påvist skade på disk ", "fikk påvist skade på disken i ", "fikk påvist skade på disk L4", "fikk påvist problemer med disk ", "fikk påvist problemer med å ", "fikk påvist problemer med å svelg",
      "fikk påvist problemer med høyrs", "fikk påvist avvik i lung", "fikk påvist at sonen ", "operasjon på det eine ", "ligger etter med regnings", "ligger etter med betalingsforplikt"
    ];
    for (const head of heads) {
      timed(head + " ".repeat(400_000), `${head}+tomrom`);
      timed(head + "a".repeat(400_000), `${head}+a`);
      timed(head + "L4 ".repeat(130_000), `${head}+L4`);
      timed(head.repeat(Math.ceil(400_000 / head.length)), `${head}×`);
    }
  });

  it("WP-SENS1 fiksrunde 5: nye kroppsord, nivåbetegnelser, stedsuttrykk, nivåvakten i parentes og etterslepsformer er lineære", () => {
    const heads = [
      "fikk påvist problemer i L4", "fikk påvist problemer i L4-", "fikk påvist problemer i nivå L", "fikk påvist problemer i kromosom", "fikk påvist problemer i brca", "fikk påvist problemer i celleprøv", "fikk påvist problemer i mammogra",
      "fikk påvist problemer i venstre h", "fikk påvist problemer inne ", "fikk påvist problemer nederst ", "fikk påvist skade på disk (", "fikk påvist skade på disk (i ", "fikk påvist at koden L4",
      "ligger litt litt litt etter med ", "er veldig veldig veldig bakpå med ", "er etter med strømregning", "can't make ", "struggling to pay ", "ikke penger til "
    ];
    for (const head of heads) {
      timed(head + " ".repeat(400_000), `${head}+tomrom`);
      timed(head + "a".repeat(400_000), `${head}+a`);
      timed(head + "L4 ".repeat(130_000), `${head}+L4`);
      timed(head + "a-".repeat(200_000), `${head}+a-`);
      timed(head.repeat(Math.ceil(400_000 / head.length)), `${head}×`);
    }
  });

  it("WP-SENS1 fiksrunde 1: lange løp av funnord etter «fikk påvist», med og uten kroppsdel til slutt, er lineære", () => {
    const stems = ["fukt", "fuktskade", "skadedyr", "muggsopp", "svakhet", "mangel", "sprekkdannelse", "feil-", "bygg", "el", "sopp "];
    for (const length of [100_000, 400_000]) {
      for (const stem of stems) {
        const run = stem.repeat(Math.ceil(length / stem.length));
        timed(`fikk påvist ${run}`, `${stem}×${length}`);
        timed(`fikk påvist ${run} i hjertet`, `${stem}×${length} i hjertet`);
      }
    }
  });
});
