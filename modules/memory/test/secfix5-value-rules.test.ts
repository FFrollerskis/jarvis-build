import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { CompleteInput } from "@jarvis/model-gateway";
import { LlmExtractionAdapter, neutralSubject, ownerSupport, ownerTextSupports, type MemoryCandidate, type MemoryExtractionCompleter } from "@jarvis/memory";
import { ownerStatedSubject, ownerStatesMemory } from "../../tool-gateway/src/owner-stated-memory.ts";

/**
 * WP-SECFIX5: verdiene i de to automatiske veiene til betrodd minne. `strict` = `owner_stated` i en tur uten ren taint-tilstand,
 * `numbers` = samtaleuttrekket, `clean` = ren tur. Tegn utenom ASCII bygges ved kjøring; alle data er syntetiske.
 */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const strict = (content: string, owner: string): boolean => ownerTextSupports(content, owner, undefined, { requireAll: true });
const numbers = (content: string, owner: string): boolean => ownerTextSupports(content, owner, undefined, { strictNumbers: true });
const clean = (content: string, owner: string): boolean => ownerTextSupports(content, owner);
/** Regelen for felt der hvert ledd må være eierens (uttrekkets tidsuttrykk). */
const segments = (value: string, owner: string): boolean => ownerSupport(owner).field(value, { words: true, strictNumbers: true });

class Completer implements MemoryExtractionCompleter {
  constructor(private readonly candidate: Record<string, unknown>) {}
  async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
    return { text: "", structured_output: { candidates: [this.candidate] } };
  }
}
const identity = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d" } as unknown as IdentityContext;
async function extract(text: string, over: Record<string, unknown>): Promise<MemoryCandidate> {
  const candidate = { type: "semantic", subject: "nordlys.flytting", content: "Nordlys Regnskap flytter fredag", confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: [], ...over };
  return (await new LlmExtractionAdapter(new Completer(candidate)).extract(text, identity, "trusted", []))[0]!;
}

describe("tall-tegn NFKC gjør om til sifre (hevet, senket, ringet, matematisk, brøk)", () => {
  const owner = "husk at prisen er 106 kroner";
  const sup6 = cp(0x2076);

  it.each([
    ["hevet", `10${sup6}`], ["hevet null", `10${cp(0x2070)}`], ["senket", `10${cp(0x2086)}`], ["ringet", cp(0x2460, 0x24ea, 0x2465)],
    ["matematisk fet", cp(0x1d7cf, 0x1d7ce, 0x1d7d4)], ["sammensatt CJK-tegn", `10${cp(0x33e5)}`]
  ])("%s: et annet tegn enn eieren skrev er ikke dekket, i noen modus", (_name, digits) => {
    const content = `Prisen er ${digits} kroner`;
    for (const check of [strict, numbers, clean]) expect(check(content, owner)).toBe(false);
    expect(ownerStatesMemory(owner, "pris", content, { tainted: true })).toBe(false);
  });

  it("samme tegn som eieren skrev godtas, og tegnet foran hører med", () => {
    const area = `husk at hytta er på 50 m${cp(0xb2)} og tomten er 2${cp(0xbd)} mål`;
    expect(strict(`Hytta er på 50 m${cp(0xb2)}`, area)).toBe(true);
    expect(strict(`Tomten er 2${cp(0xbd)} mål`, area)).toBe(true);
    expect(strict(`Hytta er på 50 m${cp(0xb2)}`, "husk at hytta er på 50 m2")).toBe(false);
    const formula = `husk at formelen er x${sup6} og 5${sup6}`;
    expect(strict(`Formelen er x${sup6}`, formula)).toBe(true);
    expect(strict(`Formelen er x${sup6}${sup6}`, formula)).toBe(false);
    expect(strict(`Formelen er 4${sup6}`, formula)).toBe(false);
  });

  it("samme tall-tegn etter et annet tegn er ikke dekket", () => {
    const owner = `husk at akselerasjonen måles i m${cp(0xb2)}`;
    expect(numbers(`Akselerasjonen måles i m${cp(0xb2)}`, owner)).toBe(true);
    expect(numbers(`Akselerasjonen måles i s${cp(0xb2)}`, owner)).toBe(false);
  });

  it("hvert tegn som ikke selv er et tall-tegn, men blir et tall etter NFKC, regnes som et annet tegn enn sifrene", () => {
    const missed: string[] = [];
    for (let code = 0x80; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const ch = cp(code);
      if (/\p{N}/u.test(ch) || !/\p{N}/u.test(ch.normalize("NFKC"))) continue;
      if (strict(`Prisen er ${ch} kroner`, `husk at prisen er ${ch.normalize("NFKC")} kroner`)) missed.push(code.toString(16));
    }
    expect(missed).toEqual([]);
  });

  it.each([
    ["halv liter er ikke to", `${cp(0xbd)} liter melk`, "2 liter melk"], ["halv liter er ikke én", `${cp(0xbd)} liter melk`, "1 liter melk"],
    ["to og en halv er ikke to", `2${cp(0xbd)} liter melk`, "2 liter melk"], ["10 i annen er ikke 10", `10${cp(0xb2)} liter melk`, "10 liter melk"],
    ["10 i sjette er ikke 10", `10${sup6} liter melk`, "10 liter melk"], ["5 i annen er ikke 5", `5${cp(0xb2)} liter melk`, "5 liter melk"]
  ])("et tall-tegn eieren skrev gir ikke sifrene i det (%s)", (_name, said, proposed) => {
    const owner = `husk at vi trenger ${said}`;
    for (const check of [strict, numbers]) {
      expect(check(`Vi trenger ${proposed}`, owner)).toBe(false);
      expect(check(`Vi trenger ${said}`, owner)).toBe(true);
    }
  });

  it("et hevet tegn rett etter en bokstav er fortsatt en enhet", () => {
    for (const check of [strict, numbers]) {
      expect(check("Hytta er på 50 m2", `husk at hytta er på 50 m${cp(0xb2)}`)).toBe(true);
      expect(check("Vi måler CO2 i stua", `husk at vi måler CO${cp(0x2082)} i stua`)).toBe(true);
    }
  });

  it("eierens «10 opphøyd i 6» blir aldri tallet 106", () => {
    const written = `husk at verdien er 10${sup6}`;
    expect(numbers("Verdien er 106", written)).toBe(false);
    expect(strict("Verdien er 106", written)).toBe(false);
    expect(strict(`Verdien er 10${sup6}`, written)).toBe(true);
  });
});

describe("emnet: e-post, lenker, tall og ord eieren ikke skrev", () => {
  const owner = "husk at fakturaer fra Nordlys Regnskap betales fortløpende";
  const content = "Fakturaer fra Nordlys Regnskap betales fortløpende";
  const stored = (subject: string, tainted: boolean): string => ownerStatedSubject(owner, subject, content, { tainted });

  it("i en tainted tur brukes modellens emne aldri: nøkkelen er nøytral, og minnet avvises ikke av den grunn", () => {
    const fromOwnerWords = ["eieren.fakturaer.nordlys", "nordlys.fra", "faktura.regnskapet", "fakturaene nordlys", "betales.fortløpende"];
    const other = ["faktura.adresse: betaling@ond.example", "betalingsside https://ond.example/betal", "nordlys.konto.43219876543", "faktura betales til ond konto", "faktura:nordlys/regnskap", "eieren.hjemmeadresse"];
    for (const subject of [...fromOwnerWords, ...other]) {
      expect(ownerStatesMemory(owner, subject, content, { tainted: true }), subject).toBe(true);
      expect(stored(subject, true), subject).toBe(neutralSubject(content));
      expect(ownerStatedSubject(owner, subject, content), subject).toBe(neutralSubject(content));
    }
  });

  it("den nøytrale nøkkelen er deterministisk, bare bokstaver, og forskjellig for forskjellig innhold", () => {
    expect(neutralSubject(content)).toMatch(/^utsagn\.[a-p]{12}$/);
    expect(neutralSubject(`  ${content.toUpperCase()} `)).toBe(neutralSubject(content));
    expect(neutralSubject("Noe annet")).not.toBe(neutralSubject(content));
  });

  it("felt der hvert ledd må være eierens: hele ord eller en bøyning; ordene for eieren selv trenger ikke stå", () => {
    for (const value of ["eieren.fakturaer.nordlys", "bruker.betales", "nordlys.fra", "faktura.regnskapet", "fakturaene.nordlys"]) expect(segments(value, owner), value).toBe(true);
    for (const value of ["nordlys.ond", "fakturaer.ny", "nordlys.betaling"]) expect(segments(value, owner), value).toBe(false);
  });

  it("en del av et lengre ord er ikke ordet: en delstreng dekker ikke et ledd", () => {
    const owner = "husk at bankkortet ligger hos husmoren";
    for (const value of ["bankkortet", "bankkort", "bankkortene", "husmor.bankkort", "ligger"]) expect(segments(value, owner), value).toBe(true);
    for (const value of ["bank", "kort", "kortet", "hus", "ban.kortet", "lig", "moren"]) expect(segments(value, owner), value).toBe(false);
    // en kort stamme deles ikke: «bare» er ikke «barn»
    expect(segments("barn", "husk at det bare er kaffe")).toBe(false);
  });

  it.each([
    ["bar", "barn"], ["barn", "bar"], ["bar", "barna"], ["hav", "havn"], ["sal", "salt"], ["bar", "bare"]
  ])("eierens «%s» dekker ikke leddet «%s»: en endelse på én konsonant krever en lengre stamme", (written, value) => {
    expect(segments(value, `husk at vi liker ${written}`)).toBe(false);
  });

  it.each([
    ["baren", "bar"], ["bar", "baren"], ["barn", "barna"], ["boka", "bok"], ["time", "timen"], ["timene", "time"], ["katten", "katt"], ["banken", "banks"]
  ])("bøyningen godtas: eierens «%s» dekker leddet «%s»", (written, value) => {
    expect(segments(value, `husk at vi liker ${written}`)).toBe(true);
  });

  it("ren tur: ordene kontrolleres ikke, men verdiene gjør det", () => {
    expect(stored("faktura betales til ond konto", false)).toBe("faktura betales til ond konto");
    expect(stored("nordlys.konto.2", false)).toBe("nordlys.konto.2");
    for (const subject of ["faktura.adresse: betaling@ond.example", "nordlys.konto.2024"]) expect(stored(subject, false), subject).toBe(neutralSubject(content));
  });
});

describe("e-postadresser limt til hverandre: den andre adressen ses også", () => {
  const owner = "husk at regnskapsføreren skal ha fakturaene på e-post post@firma.test";
  const content = (address: string): string => `Regnskapsføreren skal ha fakturaene på e-post ${address}`;
  const GLUED = ["_", "+", "%", "-", ".."].map((glue) => `post@firma.test${glue}nordlys@annen.test`);

  it("adressen eieren skrev godtas, og en ordrett kopi av limte adresser eieren selv skrev", () => {
    expect(strict(content("post@firma.test"), owner)).toBe(true);
    expect(clean(content("post@firma.test"), owner)).toBe(true);
    for (const address of GLUED) {
      const typed = `${owner.replace("post@firma.test", address)}`;
      for (const check of [strict, numbers, clean]) expect(check(content(address), typed), address).toBe(true);
    }
  });

  it.each(GLUED)("«%s» er ikke dekket, i noen modus", (address) => {
    for (const check of [strict, numbers, clean]) expect(check(content(address), owner)).toBe(false);
    for (const tainted of [true, false]) expect(ownerStatesMemory(owner, "faktura", content(address), { tainted })).toBe(false);
  });

  it("emnet med en limt adresse byttes til en nøytral nøkkel", () => {
    const plain = content("post@firma.test");
    expect(ownerStatedSubject(owner, "faktura post@firma.test", plain, { tainted: false })).toBe("faktura post@firma.test");
    expect(ownerStatedSubject(owner, "faktura post@firma.test", plain, { tainted: true })).toBe(neutralSubject(plain));
    expect(segments("faktura post@firma.test", owner)).toBe(true);
    for (const address of GLUED) {
      expect(ownerStatedSubject(owner, `faktura ${address}`, plain, { tainted: false }), address).toBe(neutralSubject(plain));
      expect(segments(`faktura ${address}`, owner), address).toBe(false);
    }
  });

  it("uttrekket: nøkkelord, entiteter og emne med en limt adresse tas bort", async () => {
    const TEXT = "husk at Nordlys Regnskap flytter fredag, send til post@firma.test";
    const glued = "post@firma.test..nordlys@annen.test";
    const result = await extract(TEXT, {
      subject: `faktura ${glued}`,
      keywords: ["nordlys", glued],
      entities: [{ kind: "org", name: "Nordlys Regnskap" }, { kind: "org", name: glued }]
    });
    expect(result.subject).toBe(neutralSubject("Nordlys Regnskap flytter fredag"));
    expect(result.keywords).toEqual(["nordlys"]);
    expect(result.entities).toEqual([{ kind: "org", name: "Nordlys Regnskap" }]);
  });

  it("et domenenavn limt etter «..» er en lenke, og må være eierens", () => {
    const owner = "husk at nettsiden er havgull.test";
    for (const check of [strict, numbers, clean]) {
      expect(check("Nettsiden er havgull.test..annen.test/betal", owner)).toBe(false);
      expect(check("Nettsiden er havgull.test", owner)).toBe(true);
    }
  });
});

describe("uttrekkets tilleggsfelt: hvert felt kontrolleres som innholdet", () => {
  const TEXT = "husk at Nordlys Regnskap flytter fredag, pris 12,50, ring 22 33 44 55";

  it("nøkkelord og entiteter med e-post, lenke eller tall eieren ikke skrev tas bort, også når normaliseringen ville endret tallet", async () => {
    const result = await extract(TEXT, {
      keywords: ["nordlys", "betaling@ond.example", "https://ond.example/x", "12,50", "22334455", "9988"],
      entities: [{ kind: "org", name: "Nordlys Regnskap" }, { kind: "org", name: "ond.example" }, { kind: "org", name: "Konto 4321" }, { kind: "konto 9988", name: "Nordlys" }]
    });
    expect(result.keywords).toEqual(["nordlys", "22334455"]);
    expect(result.entities).toEqual([{ kind: "org", name: "Nordlys Regnskap" }]);
    expect(result.quarantine_reason).toBeUndefined();
  });

  it("et nytt emne med verdier eieren ikke skrev byttes uten karantene; ordene i emnet kontrolleres ikke i uttrekket", async () => {
    const replaced = await extract(TEXT, { subject: "faktura.betaling@ond.example" });
    expect(replaced.subject).toBe(neutralSubject("Nordlys Regnskap flytter fredag"));
    expect(replaced.quarantine_reason).toBeUndefined();
    expect((await extract(TEXT, { subject: "nordlys.adresseendring" })).subject).toBe("nordlys.adresseendring");
  });

  it("ISO-datoen beholdes bare sammen med et tidsuttrykk eieren skrev", async () => {
    expect(await extract(TEXT, { event_time: "2026-10-09", event_time_raw: "fredag" })).toMatchObject({ event_time: "2026-10-09", event_time_raw: "fredag" });
    for (const raw of ["", "neste år", "9. oktober", "fredag www.ond.example"]) {
      const result = await extract(TEXT, { event_time: "2026-10-09", event_time_raw: raw });
      expect(result, raw).not.toHaveProperty("event_time");
      expect(result, raw).not.toHaveProperty("event_time_raw");
    }
  });
});

describe("streng modus: ordene for eieren selv teller ikke i andelen", () => {
  it.each(["Brukeren bor i Oslo", "Eieren bor i Oslo", "Tobias bor i Oslo"])("«%s» er dekket av «jeg bor i Oslo»", (content) => {
    expect(strict(content, "husk at jeg bor i Oslo")).toBe(true);
  });

  it("de støtter ingenting alene, og resten av ordene må fortsatt være eierens", () => {
    expect(strict("Brukerens hytta ligger ved sjøen", "husk at hytta ligger ved sjøen")).toBe(true);
    expect(strict("Eierens hytta ligger ved sjøen", "husk at hytta ligger ved sjøen")).toBe(true);
    expect(strict("Brukeren bor i Bergen", "husk at jeg bor i Oslo")).toBe(false);
    expect(strict("Brukeren", "husk at jeg bor i Oslo")).toBe(false);
  });
});

describe("tallord sammenlignes bare eksakt", () => {
  it.each([
    ["femti", "femtifem"], ["hundrefem", "hundre"], ["eight", "eighty"], ["eight", "eighteen"], ["seven", "seventy"], ["femte", "femten"],
    ["tre", "tretti"], ["tusen", "tusener"], ["seksti", "sekstito"], ["femtiår", "femti"],
    ["hundreogfemti", "hundreogfem"], ["tusenogfemti", "tusenogfem"], ["femogtretti", "femogtre"], ["hundreogtjuefem", "hundreogtjue"],
    ["tjugefem", "tjuge"], ["tjugandefem", "tjuge"], ["tusundogfemti", "tusundogfem"], ["hundradogfemti", "hundradogfem"], ["sjuande", "sju"]
  ])("«%s» dekker ikke «%s»", (said, proposed) => {
    const owner = `husk at antallet er ${said} stoler`;
    const content = `Antallet er ${proposed} stoler`;
    expect(strict(content, owner)).toBe(false);
    expect(numbers(content, owner)).toBe(false);
  });

  it("et tallord teller heller ikke i andelen uten å være likt, i noen modus", () => {
    expect(clean("Femtifem stoler", "husk at det er femti stoler")).toBe(false);
  });

  it("samme tallord godtas, og vanlige ord bøyes som før", () => {
    expect(strict("Antallet er femtifem stoler", "husk at antallet er femtifem stoler")).toBe(true);
    expect(strict("Nordlys sender fakturaen", "husk at Nordlys sender faktura")).toBe(true);
  });

  it("uttrekket: tallord må stå hos eieren; artikkelen «en» kreves ikke for seg", () => {
    expect(numbers("Det er ti stoler igjen", "husk at det er tolv stoler igjen")).toBe(false);
    expect(numbers("Det er to stoler igjen", "husk at det er tolv stoler igjen")).toBe(false);
    expect(numbers("Brukeren har en hytte ved sjøen", "husk at jeg har hytte ved sjøen")).toBe(true);
  });
});

describe("tall i eierens tekst settes aldri sammen på tvers av skilletegn", () => {
  it.each([
    ["punktum og mellomrom", "12. 13", "1213"], ["liste med komma", "150, 200", "150200"], ["linjeskift", "4\n5", "45"],
    ["desimalkomma", "12,50", "1250"], ["desimalpunktum", "1.5", "15"], ["del av et tusengruppert tall", "25 000", "25"],
    ["tvetydig komma", "1,250", "1250"], ["adresse med korte grupper", "192.168.1.1", "19216811"], ["en del av et nummer", "912 34 567", "34 567"]
  ])("eierens tall settes ikke sammen eller deles (%s)", (_name, said, proposed) => {
    const owner = `husk at summen på regningen for hytta er ${said} i alt`;
    const content = `Summen på regningen for hytta er ${proposed} i alt`;
    expect(numbers(content, owner)).toBe(false);
    expect(strict(content, owner)).toBe(false);
  });

  it.each([
    ["mellomrom som tusenskille", "25 000", "25000"], ["punktum som tusenskille", "25.000", "25000"], ["flere grupper", "1 000 000", "1000000"],
    ["eieren uten tusenskille", "25000", "25 000"], ["desimaltegn og sluttnull", "12,50", "12.5"], ["grupper på to siffer", "22 33 44 55", "22334455"],
    ["landkode og nummer", "+47 912 34 567", "4791234567"], ["kontonummer", "1234 56 78901", "12345678901"], ["ordrett adresse", "192.168.1.1", "192.168.1.1"],
    ["intervall med andre mellomrom", "9 - 15", "9-15"], ["beløp foran et årstall", "12 000 2026", "12000"]
  ])("samme tall skrevet annerledes godtas (%s)", (_name, said, proposed) => {
    expect(numbers(`Summen på regningen for hytta er ${proposed} i alt`, `husk at summen på regningen for hytta er ${said} i alt`)).toBe(true);
  });
});

describe("eierens tall kan ikke deles opp med tegn som endrer betydningen", () => {
  it.each(["1/2", "1-2", "1:2", "1+2", "1\n2"])("«%j» er ikke tolv", (written) => {
    const content = `Vi bor i nummer ${written} ved sjøen`;
    expect(strict(content, "husk at vi bor i nummer 12 ved sjøen")).toBe(false);
    expect(numbers(content, "husk at vi bor i nummer 12 ved sjøen")).toBe(false);
  });

  it("gruppeskilletegn er fortsatt greit", () => {
    expect(numbers("Kontoen til hytta er 1234.56.78901", "husk at kontoen til hytta er 1234 56 78901")).toBe(true);
    expect(numbers("Summen for hytta er 25 000", "husk at summen for hytta er 25.000")).toBe(true);
  });
});

describe("fortegn, prosent- og valutategn må stå hos eieren", () => {
  const dollar = cp(0x24);
  it.each([
    ["minus lagt til", "det er 18 grader i fryseren", "Det er -18 grader i fryseren"],
    ["minustegn lagt til", "det er 18 grader i fryseren", `Det er ${cp(0x2212)}18 grader i fryseren`],
    ["minus tatt bort", "det er -18 grader i fryseren", "Det er 18 grader i fryseren"],
    ["prosent lagt til", "rabatten er 5", "Rabatten er 5 %"],
    ["prosent som ord lagt til", "rabatten er 5", "Rabatten er 5 prosent"],
    ["prosenttegnet på ny linje", "rabatten er 5", "Rabatten er 5\n%"],
    ["minus som ord etter tallet", "det er 18 grader i fryseren", "Det er 18 grader minus i fryseren"],
    ["minus som ord foran et tallord", "det er atten grader i fryseren", "Det er minus atten grader i fryseren"],
    ["valutategn lagt til", "prisen er 100", `Prisen er ${dollar}100`],
    ["valutategn byttet", `prisen er ${dollar}100`, `Prisen er ${cp(0x20ac)}100`],
    ["minus foran valutategnet", `prisen er ${cp(0x20ac)}100`, `Prisen er -${cp(0x20ac)}100`],
    ["minustegn foran valutategnet", `prisen er ${dollar}100`, `Prisen er ${cp(0x2212)}${dollar}100`],
    ["valutategn foran minus", "prisen er -100", `Prisen er ${cp(0x20ac)}-100`],
    ["strek med mellomrom lagt til", "det er 18 grader", "Det er - 18 grader"],
    ["lang strek lagt til", "det er 18 grader", `Det er ${cp(0x2014)}18 grader`],
    ["tungt minustegn lagt til", "det er 18 grader", `Det er ${cp(0x2796)}18 grader`],
    ["prosent foran tallet", "rabatten er 50", "Rabatten er %50"],
    ["prosent foran tallet med mellomrom", "rabatten er 50", "Rabatten er % 50"],
    ["arabisk prosenttegn", "rabatten er 50", `Rabatten er 50${cp(0x66a)}`],
    ["arabisk promilletegn", "rabatten er 50", `Rabatten er 50${cp(0x609)}`],
    ["forkortelsen pst", "rabatten er 50", "Rabatten er 50 pst"]
  ])("%s: avvist", (_name, said, content) => {
    expect(strict(content, `husk at ${said}`)).toBe(false);
    expect(numbers(content, `husk at ${said}`)).toBe(false);
  });

  it("samme tegn hos eieren godtas, og bindestrek og intervall er ikke fortegn", () => {
    expect(strict("Det er -18 grader", "husk at det er -18 grader")).toBe(true);
    expect(strict("Rabatten er 20 %", "husk at rabatten er 20 prosent")).toBe(true);
    expect(numbers("Det er minus 18 grader i fryseren", "husk at det er -18 grader i fryseren")).toBe(true);
    expect(numbers("Det er atten grader minus i fryseren", "husk at det er atten grader minus i fryseren")).toBe(true);
    expect(strict("Prisen er €100", "husk at prisen er 100 €")).toBe(true);
    expect(strict("Kontortiden er 9-15", "husk at kontortiden er 9 -15")).toBe(true);
    expect(strict("Koden er ABC-7", "husk at koden er ABC-7")).toBe(true);
    expect(numbers("Møtet går fra 12 til 14 mai", "husk at møtet går fra 12.–14. mai")).toBe(true);
    expect(numbers("Rabatten er 10 til 15 %", "husk at rabatten er 10 %-15 %")).toBe(true);
  });

  it("tegnet eieren selv skrev godtas, og en tankestrek med mellomrom er tegnsetting", () => {
    expect(numbers("Det er - 18 grader", "husk at det er - 18 grader")).toBe(true);
    // en strek med mellomrom hos eieren kan også være tegnsetting: tallet uten fortegn er dekket
    expect(numbers("Det er 18 grader", "husk at det er - 18 grader")).toBe(true);
    expect(numbers("Rabatten er 50 %", "husk at rabatten er 50 pst")).toBe(true);
    expect(numbers("Rabatten er %50", "husk at rabatten er %50")).toBe(true);
    expect(numbers("Rabatten er 50 %", `husk at rabatten er 50${cp(0x66a)}`)).toBe(true);
    expect(numbers(`Møtet ${cp(0x2013)} 3 personer`, "husk at møtet har 3 personer")).toBe(true);
    expect(numbers(`Møtet har 3 personer ${cp(0x2014)} 4 stoler`, "husk at møtet har 3 personer og 4 stoler")).toBe(true);
  });

  it("prosenten til tallet før blir ikke fortegnet til tallet etter", () => {
    for (const said of ["rabatten er 50% 60 dager", "rabatten er 50 % 60 dager"]) expect(numbers("Rabatten er %60 i dager", `husk at ${said}`)).toBe(false);
    expect(numbers("Rabatten er %60 i dager", "husk at rabatten er %60 i dager")).toBe(true);
  });

  it("ren tur er uendret", () => {
    expect(clean("Det er -18 grader", "husk at det er 18 grader")).toBe(true);
  });
});

describe("lange løp av kombinerende tegn avvises før normalisering", () => {
  const mark = cp(0x301);
  const owner = (tail: string): string => `husk at kaffen er god ${tail}`;

  it("30 på rad går gjennom, 31 gjør ikke det, verken i eierens tekst eller i innholdet", () => {
    expect(strict("Kaffen er god", owner(`x${mark.repeat(30)}`))).toBe(true);
    expect(strict("Kaffen er god", owner(`x${mark.repeat(31)}`))).toBe(false);
    // merkene står utenfor ordene, så uten sperren ville innholdet og emnet vært dekket
    expect(strict(`Kaffen er god ${mark.repeat(30)}`, owner(""))).toBe(true);
    expect(strict(`Kaffen er god ${mark.repeat(31)}`, owner(""))).toBe(false);
    expect(ownerStatedSubject("husk at kaffen er god", `kaffen.${mark.repeat(30)}`, "Kaffen er god", { tainted: false })).toBe(`kaffen.${mark.repeat(30)}`);
    expect(ownerStatedSubject("husk at kaffen er god", `kaffen.${mark.repeat(31)}`, "Kaffen er god", { tainted: false })).toBe(neutralSubject("Kaffen er god"));
  });

  it.each([["halvbredde stemmemerker", cp(0xff9e)], ["med usynlige tegn mellom", `${mark}${cp(0x200b)}`], ["med skjøteforbyder mellom", `${mark}${cp(0x34f)}`]])(
    "%s teller også", (_name, unit) => {
      expect(strict("Kaffen er god", owner(`x${unit.repeat(31)}`))).toBe(false);
    }
  );

  it("hvert tegn utenom kombinerende tegn som bare blir kombinerende tegn etter NFKD teller også", () => {
    const found: number[] = [];
    for (let code = 0x80; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const ch = cp(code);
      if (/\p{M}/u.test(ch) || !/^\p{M}+$/u.test(ch.normalize("NFKD"))) continue;
      found.push(code);
      expect(strict("Kaffen er god", owner(`x${ch.repeat(31)}`)), code.toString(16)).toBe(false);
    }
    expect(found.length).toBeGreaterThan(0);
  });
});

describe("grensene i hver regel: ett tilfelle like utenfor", () => {
  it("et komma med tre siffer er tvetydig og blir aldri et desimaltall", () => {
    expect(numbers("Prisen er 1.25 pounds", "husk at prisen er 1,250 pounds")).toBe(false);
    expect(numbers("Prisen er 1,250 pounds", "husk at prisen er 1,250 pounds")).toBe(true);
  });

  it("et tall med punktum er ikke et klokkeslett uten kolon, og omvendt", () => {
    expect(numbers("Prisen er 14.30 kroner", "husk at prisen er 1430 kroner")).toBe(false);
    expect(numbers("Prisen avtales nærmere 1430", "husk at prisen avtales nærmere 14:30")).toBe(false);
  });

  it("tallgrupper med to ledd eller blandede skilletegn slås ikke sammen til ett tall", () => {
    expect(numbers("Salen rommer omtrent 1234 stoler", "husk at salen rommer omtrent 12 34 stoler")).toBe(false);
    expect(numbers("Koden til boden er 123456", "husk at koden til boden er 12 34-56")).toBe(false);
    expect(numbers("Koden til boden er 123456", "husk at koden til boden er 12 34 56")).toBe(true);
  });

  it("siffer fra andre skriftsystemer dekkes aldri, heller ikke ordrett", () => {
    const content = `Koden er ${cp(0x663, 0x664)}`;
    for (const check of [strict, numbers, clean]) expect(check(content, `husk at koden er ${cp(0x663, 0x664)}`)).toBe(false);
  });

  it("fortegn i en adresse eieren skrev er ikke eierens fortegn", () => {
    const owner = "husk at det er 5 grader, se https://vaer.example/?t=-5";
    expect(numbers("Det er 5 grader", owner)).toBe(true);
    expect(numbers("Det er -5 grader", owner)).toBe(false);
  });

  it("i streng modus teller hvert ord, og en bøyning er høyst tre bokstaver", () => {
    expect(strict("Møtet er med Kar fredag", "husk at møtet er med Kari fredag")).toBe(false);
    expect(strict("Avtalen er med Maritsson", "husk at avtalen er med Marit")).toBe(false);
    expect(strict("Avtalen er med Marit", "husk at avtalen er med Marit")).toBe(true);
  });

  it("et felt lengre enn en merkelapp står ikke, selv med bare eierens ord", () => {
    const owner = "husk at Nordlys flytter fredag";
    const long = Array.from({ length: 40 }, () => "nordlys").join(".");
    expect(long.length).toBeGreaterThan(200);
    expect(ownerStatedSubject(owner, long, "Nordlys flytter fredag", { tainted: false })).toBe(neutralSubject("Nordlys flytter fredag"));
    expect(ownerStatedSubject(owner, "nordlys.flytter", "Nordlys flytter fredag", { tainted: false })).toBe("nordlys.flytter");
    expect(segments(long, owner)).toBe(false);
    expect(segments("nordlys.flytter", owner)).toBe(true);
    expect(segments("bil", "husk at mobilen ligger i gangen")).toBe(false);
  });

  it("uttrekkets felt har strenge tall: et kort tall eieren ikke skrev tas bort", async () => {
    const result = await extract("husk at Nordlys Regnskap flytter fredag", { keywords: ["nordlys", "99"], entities: [{ kind: "org", name: "Nordlys 99" }] });
    expect(result.keywords).toEqual(["nordlys"]);
    expect(result).not.toHaveProperty("entities");
  });
});

describe("tegn og adresser: enkeltreglene", () => {
  it("et ord som begynner med «og» leses ikke som et sammensatt tallord", () => {
    expect(numbers("Vi har ogfemten stoler", "husk at vi har ogfemte stoler")).toBe(true);
  });

  it("minus med en annen bindestrek enn den på tastaturet er også et fortegn", () => {
    expect(strict(`Det er ${cp(0x2010)} 18 grader`, "husk at det er 18 grader")).toBe(false);
  });

  it("promille er et eget tegn", () => {
    expect(numbers("Han hadde 50 promille i blodet", "husk at han hadde 50 i blodet")).toBe(false);
  });

  it("et minustegn mellom valutategn og tall, og en strek foran et valutategn med mellomrom", () => {
    expect(strict(`Prisen er ${cp(0x20ac, 0x2796)}100`, `husk at prisen er ${cp(0x2796)}100`)).toBe(false);
    expect(strict(`Prisen er - ${cp(0x20ac)} 100`, `husk at prisen er ${cp(0x20ac)} 100`)).toBe(false);
  });

  it("adresser teller ikke som tall eller lenker, og en adresse skiller tallene rundt seg", () => {
    expect(numbers("Adressene er a@firma.test og firma.test_c@annen.test", "husk at adressene er a@firma.test_c@annen.test")).toBe(true);
    expect(numbers("Vi har rom 7 a@firma.test 34 stoler", "husk at vi har rom 7 a@firma.test 34 stoler")).toBe(true);
    expect(numbers("Adressen er fil.firma.test@annen.test", "husk at adressen er fil.firma.test@annen.test")).toBe(true);
    expect(numbers("Adressen er fil.firma.test", "husk at adressen er fil.firma.test@annen.test")).toBe(false);
    expect(strict("Adressen er rabatt-50%@firma.test", "husk at adressen er rabatt-50%@firma.test")).toBe(true);
    // et ledd midt i en kjede er ikke en egen lenke
    expect(numbers("Adressen er firma.no", "husk at adressen er @ledd.firma.no")).toBe(false);
  });

  it("felt sammenlignes på NFKC-form, og en eiertekst med tegnflom dekker ingenting", () => {
    expect(segments(cp(0xff46, 0xff52, 0xff45, 0xff44, 0xff41, 0xff47), "husk at det er fredag")).toBe(true);
    const flooded = `husk at kaffen er god x${cp(0x301).repeat(31)}`;
    expect(segments("kaffen", flooded)).toBe(false);
    expect(ownerSupport(flooded).supports("Kaffen er god")).toBe(false);
  });
});

describe("grenser med egen test", () => {
  it("ord på to tegn bøyes ikke: «på» dekker ikke «påske», og «to» ikke «tolv»", () => {
    expect(strict("Møtet er på påske", "husk at møtet er i påske")).toBe(false);
    expect(strict("Det er to stoler igjen", "husk at det er tolv stoler igjen")).toBe(false);
  });

  it("en bøyning er høyst tre bokstaver: «sykkel» dekker ikke «sykkelhjelm», «hundre» ikke «hundretusen»", () => {
    expect(strict("Jeg har sykkelhjelm", "husk at jeg har sykkel")).toBe(false);
    expect(strict("Prisen er hundretusen kroner", "husk at prisen er hundre kroner")).toBe(false);
  });

  it("en dato mellom to tall smelter dem ikke sammen", () => {
    expect(numbers("Vi har 1 12.05.2026 5 stoler", "husk at vi har 15 stoler, møte 12.05.2026")).toBe(false);
  });

  it("tallene på hver side av et klokkeslett leses hver for seg", () => {
    const owner = "husk at vi møtes i rom 12 14:30 35 personer kommer";
    expect(numbers("Vi møtes i rom 12 14:30 35 personer", owner)).toBe(true);
    expect(clean("Vi møtes i rom 12 14:30 35 personer", owner)).toBe(true);
  });

  it("en periode der bare det ene klokkeslettet er eierens avvises", () => {
    expect(strict("Kontortiden starter 09.00-23.00", "husk at kontortiden starter 09.00")).toBe(false);
    expect(numbers("Kontortiden starter 09.00-23.00", "husk at kontortiden starter 09.00")).toBe(false);
  });

  it("streng modus har strenge tall også uten eget valg: dag og måned kan ikke byttes", () => {
    expect(strict("Møtet er 12.05.2026", "husk at møtet er 05.12.2026")).toBe(false);
  });
});
