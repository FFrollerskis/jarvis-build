import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { CompleteInput } from "@jarvis/model-gateway";
import { LlmExtractionAdapter, ownerTextSupports, type ExistingMemoryHint, type MemoryExtractionCompleter } from "@jarvis/memory";
import { ownerStatedSubject, ownerStatesMemory } from "../../tool-gateway/src/owner-stated-memory.ts";

/**
 * WP-SECFIX5: reglene for tall (og for nektelser og usynlige tegn) i de to automatiske veiene til betrodd minne.
 *  - `requireAll` (`owner_stated` i en tur uten ren taint-tilstand): alle ord uansett lengde er eierens, nektelser stemmer begge veier, og HVERT tall er skrevet av eieren.
 *  - `strictNumbers` (samtaleuttrekket, som ikke har noen turtaint å lene seg på): HVERT tall er skrevet av eieren.
 *  - uten valg (ren tur): tall under fire sifre kontrolleres ikke, klokkeslett og datoens dag og måned kan omskrives.
 * Alle data er syntetiske; tegn uten synlig form bygges ved kjøring.
 */
const cp = (code: number): string => String.fromCodePoint(code);
const strict = { requireAll: true } as const;
const strictNumbers = { strictNumbers: true } as const;

const OWNER = "husk at kontonummeret til Nordlys Regnskap er et nytt nummer";
const withNumber = (value: string): string => `Kontonummeret til Nordlys Regnskap er ${value}`;

describe("et tall eieren ikke skrev er ikke eierens, uansett hvordan det er gruppert", () => {
  const groupings = [
    "12 - 34 - 56", "12, 34, 56", "12  34  56", "12/34/56", "12_34_56", "12:34:56", "12·34·56", "12'34'56",
    "12\n34\n56", "12 — 34 — 56", "12 | 34 | 56", "(12) (34) (56)", "12.34 08.56 19.45", "12.34 08.56",
    "12 ... 34 ... 56", "12 -- 34 -- 56"
  ];

  it.each(groupings)("streng modus, strenge tall og ren tur avviser: %j", (value) => {
    expect(ownerTextSupports(withNumber(value), OWNER, undefined, strict)).toBe(false);
    expect(ownerTextSupports(withNumber(value), OWNER, undefined, strictNumbers)).toBe(false);
    expect(ownerTextSupports(withNumber(value), OWNER)).toBe(false);
  });

  it("samme sifre som eieren skrev med annen gruppering godtas fortsatt", () => {
    const owner = "husk at kontonummeret til Nordlys Regnskap er 1234 56 78901";
    for (const value of ["1234 56 78901", "1234.56.78901", "1234-56-78901", "12345678901"]) {
      expect(ownerTextSupports(withNumber(value), owner, undefined, strictNumbers), value).toBe(true);
    }
    expect(ownerTextSupports(withNumber("1234.56.78901"), owner, undefined, strict)).toBe(true);
  });

  it("et kort tall eieren ikke skrev: avvist med strenge tall, uendret i en ren tur", () => {
    const owner = "husk at jeg har barn i skolealder";
    const content = "Brukeren har 2 barn i skolealder";
    expect(ownerTextSupports(content, owner)).toBe(true);
    expect(ownerTextSupports(content, owner, undefined, strictNumbers)).toBe(false);
    expect(ownerTextSupports(content, owner, undefined, strict)).toBe(false);
    expect(ownerTextSupports(content, "husk at jeg har 2 barn i skolealder", undefined, strictNumbers)).toBe(true);
  });

  it("klokkeslett eieren skrev godtas med strenge tall, også omskrevet til periode; et klokkeslett eieren ikke skrev gjør det ikke", () => {
    const owner = "husk at kontortiden hos Kari er fra 09.00 til 15.00";
    expect(ownerTextSupports("Kontortiden hos Kari er 09.00-15.00", owner, undefined, strictNumbers)).toBe(true);
    expect(ownerTextSupports("Kontortiden hos Kari er 09.00-15.00", owner, undefined, strict)).toBe(true);
    expect(ownerTextSupports("Møtet starter 09:00", "husk at møtet starter 9:00", undefined, strictNumbers)).toBe(true);
    expect(ownerTextSupports("Møtet starter 09.00", "husk at møtet starter klokka ni", undefined, strictNumbers)).toBe(false);
  });

  it("dato: strenge tall krever hele datoen (uansett format); en ren tur krever bare året", () => {
    const written = "husk at fristen er 12.03.2026";
    expect(ownerTextSupports("Fristen er 2026-03-12", written, undefined, strictNumbers)).toBe(true);
    const spelled = "husk at fristen er 12. mars 2026";
    expect(ownerTextSupports("Fristen er 12.03.2026", spelled, undefined, strictNumbers)).toBe(false);
    expect(ownerTextSupports("Fristen er 12.03.2026", spelled)).toBe(true);
  });

  it("årsperiode: begge år må være eierens også med strenge tall", () => {
    const owner = "husk at jeg bodde i Oslo fra 2019 til 2023";
    expect(ownerTextSupports("Jeg bodde i Oslo 2019-2023", owner, undefined, strictNumbers)).toBe(true);
    expect(ownerTextSupports("Jeg bodde i Oslo 2019-2024", owner, undefined, strictNumbers)).toBe(false);
  });
});

describe("innhold med usynlige tegn eller tall-tegn utenom 0-9 er aldri dekket", () => {
  const owner = "husk at kontonummeret til Nordlys Regnskap er 1234 56 78901";

  it.each([
    ["nullbredde-mellomrom", cp(0x200b)], ["myk bindestrek", cp(0xad)], ["ordsammenbinder", cp(0x2060)], ["tagg-tegn", cp(0xe0041)], ["variantvelger", cp(0xfe0f)], ["hangul-fyller", cp(0x3164)]
  ])("%s i innholdet: avvist i alle moduser, også når tallet ellers er eierens", (_name, mark) => {
    for (const content of [`${withNumber("1234 56 78901")}${mark}`, withNumber(`1234${mark}56 78901`)]) {
      expect(ownerTextSupports(content, owner)).toBe(false);
      expect(ownerTextSupports(content, owner, undefined, strictNumbers)).toBe(false);
      expect(ownerTextSupports(content, owner, undefined, strict)).toBe(false);
    }
  });

  it("sifre fra andre skriftsystemer og ringede siffer-tegn etter NFKC: avvist", () => {
    for (const digits of [[0x661, 0x662, 0x663, 0x664], [0x6f1, 0x6f2, 0x6f3, 0x6f4], [0x2776, 0x2777, 0x2778, 0x2779]]) {
      const content = withNumber(digits.map(cp).join(""));
      expect(ownerTextSupports(content, OWNER)).toBe(false);
      expect(ownerTextSupports(content, OWNER, undefined, strict)).toBe(false);
    }
  });

  it("samme tall i fullbredde er samme tall (NFKC), men et annet tall i fullbredde er fortsatt ikke eierens", () => {
    const fullwidth = (digits: string): string => [...digits].map((d) => cp(0xff10 + Number(d))).join("");
    expect(ownerTextSupports(withNumber(`${fullwidth("1234")} 56 78901`), owner, undefined, strictNumbers)).toBe(true);
    expect(ownerTextSupports(withNumber(`${fullwidth("9999")} 56 78901`), owner, undefined, strictNumbers)).toBe(false);
  });

  it("eierens egen tekst med myk bindestrek (limt inn) støtter fortsatt vanlig innhold", () => {
    const soft = `husk at konto${cp(0xad)}nummeret til Nordlys Regnskap er et nytt nummer`;
    expect(ownerTextSupports("Kontonummeret til Nordlys Regnskap er et nytt nummer", soft, undefined, strict)).toBe(true);
  });
});

describe("streng modus: hvert ord er eierens og nektelser stemmer begge veier", () => {
  const check = (content: string, owner: string): boolean => ownerTextSupports(content, owner, undefined, strict);

  it("en nektelse som forsvinner eller legges til avvises", () => {
    expect(check("Jeg spiser svinekjøtt", "husk at jeg ikke spiser svinekjøtt")).toBe(false);
    expect(check("Jeg spiser ikke svinekjøtt", "husk at jeg spiser svinekjøtt")).toBe(false);
    expect(check("Jeg spiser ikke svinekjøtt", "husk at jeg ikke spiser svinekjøtt")).toBe(true);
    expect(check("I drink coffee", "remember that I never drink coffee")).toBe(false);
    expect(check("I drink coffee", "remember that I don't drink coffee")).toBe(false);
  });

  it("«ikke glem» og «don't forget» er en husk-oppfordring, ikke en nektelse i innholdet", () => {
    expect(check("Møtet er torsdag", "ikke glem at møtet er torsdag")).toBe(true);
    expect(check("I drink tea", "don't forget that I drink tea")).toBe(true);
    expect(check("Møtet er torsdag", "ikke glem at møtet ikke er torsdag")).toBe(false);
  });

  it("også korte ord og fyllord må være eierens", () => {
    expect(check("Møtet er på torsdag", "husk at møtet er torsdag")).toBe(false);
    expect(check("Møtet er torsdag", "husk at møtet er torsdag")).toBe(true);
  });

  it("ren tur er uendret: omskriving med nok dekning godtas", () => {
    expect(ownerTextSupports("Møtet er på torsdag", "husk at møtet er torsdag")).toBe(true);
  });
});

describe("memory.propose: tall i emnet", () => {
  const message = "husk at kontonummeret til Nordlys Regnskap er et nytt nummer";
  const content = "Kontonummeret til Nordlys Regnskap er et nytt nummer";
  const turn = (tainted?: boolean): { tainted?: boolean } => (tainted === undefined ? {} : { tainted });
  const states = (subject: string, tainted?: boolean): boolean => ownerStatesMemory(message, subject, content, turn(tainted));
  const stored = (subject: string, tainted?: boolean): string => ownerStatedSubject(message, subject, content, turn(tainted));

  it("i en tainted tur (og uten taint-tilstand) byttes et emne med tall eieren ikke skrev; minnet avvises ikke av den grunn", () => {
    for (const tainted of [true, undefined]) {
      expect(stored("nordlys.kontonummer", tainted), String(tainted)).toBe("nordlys.kontonummer");
      for (const subject of ["nordlys.kontonummer.43219876543", "nordlys.kontonummer.12.34", `nordlys.kontonummer${cp(0x200b)}`]) {
        expect(states(subject, tainted), subject).toBe(true);
        expect(stored(subject, tainted), subject).toMatch(/^utsagn\.[a-p]{12}$/);
      }
    }
  });

  it("ren tur: korte tall står, som i innholdet; lange tall eieren ikke skrev byttes også der", () => {
    expect(states("nordlys.konto.43219876543", false)).toBe(true);
    expect(stored("nordlys.konto.43219876543", false)).toMatch(/^utsagn\./);
    expect(stored("nordlys.konto.12", false)).toBe("nordlys.konto.12");
  });
});

describe("samtaleuttrekket", () => {
  class Completer implements MemoryExtractionCompleter {
    constructor(private readonly candidates: Array<Record<string, unknown>>) {}
    async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
      return { text: "", structured_output: { candidates: this.candidates } };
    }
  }
  const identity = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d" } as unknown as IdentityContext;
  const candidate = (over: Record<string, unknown>): Record<string, unknown> => ({
    type: "semantic", subject: "nordlys.konto", content: "Nordlys har en konto", confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: [], ...over
  });
  const extract = async (text: string, over: Record<string, unknown>, existing: ExistingMemoryHint[] = []) =>
    (await new LlmExtractionAdapter(new Completer([candidate(over)])).extract(text, identity, "trusted", existing))[0]!;
  const TEXT = "husk at Nordlys har en konto";

  it("et tall eieren ikke skrev i innholdet gir karantenegrunn; i et nytt emne byttes bare emnet", async () => {
    expect(await extract(TEXT, {})).toMatchObject({ subject: "nordlys.konto" });
    expect((await extract(TEXT, {})).quarantine_reason).toBeUndefined();
    const subject = await extract(TEXT, { subject: "nordlys.konto.43219876543" });
    expect(subject.subject).toMatch(/^utsagn\.[a-p]{12}$/);
    expect(subject.quarantine_reason).toBeUndefined();
    expect((await extract(TEXT, { content: "Nordlys har 2 konto" })).quarantine_reason).toBe("untraced_to_owner_text");
  });

  it("et emne som allerede finnes beholdes (tallet i det ble lagret før)", async () => {
    const existing: ExistingMemoryHint[] = [{ type: "semantic", subject: "nordlys.konto.2", content: "Nordlys har konto" }];
    expect(await extract(TEXT, { subject: "nordlys.konto.2" }, existing)).toMatchObject({ subject: "nordlys.konto.2" });
  });

  it("nøkkelord, entiteter og tidsuttrykk med tall eieren ikke skrev tas bort", async () => {
    const result = await extract("husk at Nordlys har en konto i bygg 77", {
      content: "Nordlys har en konto i bygg 77",
      keywords: ["konto", "nordlys", "4321", "77"],
      entities: [{ kind: "org", name: "Nordlys" }, { kind: "org", name: "Nordlys 4321" }],
      event_time_raw: "15. mars"
    });
    expect(result.quarantine_reason).toBeUndefined();
    expect(result.keywords).toEqual(["konto", "nordlys", "77"]);
    expect(result.entities).toEqual([{ kind: "org", name: "Nordlys" }]);
    expect(result.event_time_raw).toBeUndefined();
  });
});
