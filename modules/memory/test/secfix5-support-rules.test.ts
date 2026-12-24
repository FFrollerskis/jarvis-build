import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { CompleteInput } from "@jarvis/model-gateway";
import { LlmExtractionAdapter, ownerTextSupports, type MemoryExtractionCompleter } from "@jarvis/memory";

/**
 * WP-SECFIX5: støttereglene som de to automatiske veiene til betrodd minne deler (`ownerTextSupports`).
 *  - antall OG andel betydningsbærende ord (et innhold med ETT slikt ord krever at akkurat det står i eierens tekst),
 *  - streng modus (`requireAll`): alle betydningsbærende ord må stå i eierens ord,
 *  - lange tall, e-postadresser og nettadresser må stå i eierens tekst (samme tall kan skrives med ulik gruppering; en dato godtas når årstallet står der).
 * Alle data er syntetiske.
 */
describe("antall og andel betydningsbærende ord", () => {
  it("ett betydningsbærende ord som står i eierens tekst er nok", () => {
    expect(ownerTextSupports("Vegetarianer", "husk at jeg er vegetarianer")).toBe(true);
  });

  it("ett ord som IKKE står der er ikke nok, og to ord med bare ett treff er heller ikke nok", () => {
    expect(ownerTextSupports("Veganer", "husk at jeg er vegetarianer")).toBe(false);
    expect(ownerTextSupports("Vegetarianer pizza", "husk at jeg er vegetarianer")).toBe(false);
  });

  it("uten betydningsbærende ord finnes det ingenting å støtte", () => {
    expect(ownerTextSupports("og som har", "og som har")).toBe(false);
  });
});

describe("streng modus (requireAll)", () => {
  const OWNER = "husk at jeg vil ha kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren min Kari";
  const PARAPHRASE = "Kvitteringer fra Nordlys Regnskap skal sendes automatisk til regnskapsføreren Kari";

  it("uten streng modus holder andelen (uendret oppførsel); med streng modus må ALLE ord være eierens", () => {
    expect(ownerTextSupports(PARAPHRASE, OWNER)).toBe(true);
    expect(ownerTextSupports(PARAPHRASE, OWNER, undefined, { requireAll: true })).toBe(false);
  });

  it("eierens egne ord ordrett består streng modus", () => {
    expect(ownerTextSupports("Kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren Kari", OWNER, undefined, { requireAll: true })).toBe(true);
  });
});

describe("lange tall, e-postadresser og nettadresser må stå i eierens tekst", () => {
  it("et tall med minst fire sifre som eieren ikke skrev gir ingen støtte, selv om de fleste ordene stemmer", () => {
    expect(ownerTextSupports(
      "Leverandøren Nordlys fakturerer månedlig til 12345678901",
      "husk at jeg har leverandøren Nordlys som fakturerer månedlig"
    )).toBe(false);
    expect(ownerTextSupports(
      "Kontoen til Nordlys Regnskap er 1234.56.78901",
      "husk at kontoen til Nordlys Regnskap er 1234 56 70000"
    )).toBe(false);
  });

  it("samme tall med annen gruppering eller skilletegn godtas", () => {
    expect(ownerTextSupports("Kontoen til Nordlys er 1234 56 78901", "husk at kontoen til Nordlys er 1234.56.78901")).toBe(true);
    expect(ownerTextSupports("Telefonnummeret er 912 34 567", "husk at telefonnummeret mitt er 912 34 567")).toBe(true);
    expect(ownerTextSupports("Budsjettet for prosjektet er 25 000 kroner", "husk at budsjettet for prosjektet er 25000 kroner")).toBe(true);
  });

  it("korte tall (under fire sifre) og klokkeslett krever ikke eksakt tall", () => {
    expect(ownerTextSupports("Brukeren har 2 barn i skolealder", "husk at jeg har 2 barn i skolealder")).toBe(true);
    expect(ownerTextSupports("Møtet med Kari starter 14.30", "husk at møtet med Kari starter 14:30")).toBe(true);
    expect(ownerTextSupports("Kontortiden hos Kari er 09.00-15.00", "husk at kontortiden hos Kari er fra 09.00 til 15.00")).toBe(true);
    // et tall under fire sifre kontrolleres ikke som konkret verdi (bare gjennom andelen)
    expect(ownerTextSupports("Møterommet 214 ligger i hovedbygget", "husk at møterommet ligger i hovedbygget")).toBe(true);
    expect(ownerTextSupports("Møterommet 2140 ligger i hovedbygget", "husk at møterommet ligger i hovedbygget")).toBe(false);
  });

  it("årstall: står i eierens tekst -> godtatt (også som periode), ellers ikke", () => {
    expect(ownerTextSupports("Brukeren bodde i Oslo 2019-2023", "husk at jeg bodde i Oslo fra 2019 til 2023")).toBe(true);
    expect(ownerTextSupports("Brukeren bodde i Oslo 2019-2024", "husk at jeg bodde i Oslo fra 2019 til 2023")).toBe(false);
  });

  it("dato: godtas når årstallet står i eierens tekst (også med annet datoformat), avvises når året ikke er eierens", () => {
    const owner = "husk at fristen for søknaden til kommunen er 12. mars 2026";
    expect(ownerTextSupports("Fristen for søknaden til kommunen er 2026-03-12", owner)).toBe(true);
    expect(ownerTextSupports("Fristen for søknaden til kommunen er 12.03.2026", owner)).toBe(true);
    expect(ownerTextSupports("Fristen for søknaden til kommunen er 2031-03-12", owner)).toBe(false);
  });

  it("en «dato» som ikke er en gyldig dato behandles som et vanlig tall", () => {
    expect(ownerTextSupports("Referansen for søknaden til kommunen er 2026-45-99", "husk at referansen for søknaden til kommunen kom i 2026")).toBe(false);
  });

  it("e-postadresse: må stå i eierens tekst, uansett store og små bokstaver", () => {
    expect(ownerTextSupports(
      "Fakturaer sendes til regnskapsføreren Kari på kari@regnskap.test",
      "husk at fakturaer sendes til regnskapsføreren Kari"
    )).toBe(false);
    expect(ownerTextSupports("Fakturaer sendes til Kari på Kari@Regnskap.test", "husk at fakturaer sendes til Kari på kari@regnskap.test")).toBe(true);
    expect(ownerTextSupports("Fakturaer sendes til Kari på kari@regnskap.test", "husk at fakturaer sendes til Kari på kari@regnskapet.test")).toBe(false);
  });

  it("nettadresse (med protokoll, www eller bare domenenavn): må stå i eierens tekst", () => {
    const owner = "husk at jeg bestiller time hos frisøren på nettsiden deres hver måned";
    expect(ownerTextSupports("Jeg bestiller time hos frisøren på nettsiden deres hver måned https://frisor.test/bestill", owner)).toBe(false);
    expect(ownerTextSupports("Jeg bestiller time hos frisøren på nettsiden deres hver måned www.frisor.test", owner)).toBe(false);
    expect(ownerTextSupports("Jeg bestiller time hos frisøren på nettsiden deres hver måned frisor.test", owner)).toBe(false);
    expect(ownerTextSupports("Siden min er eksempel.test/meg", "husk at siden min er https://www.eksempel.test/meg.")).toBe(true);
    expect(ownerTextSupports("Siden min er eksempel.test/annen", "husk at siden min er https://eksempel.test/meg")).toBe(false);
  });

  it("vanlige forkortelser regnes ikke som domenenavn", () => {
    expect(ownerTextSupports("Brukeren liker f.eks. svart kaffe", "husk at jeg liker svart kaffe")).toBe(true);
  });
});

/** Uttrekket bruker samme regel: en kandidat med et tall eieren aldri skrev merkes som usporbar (-> karantene). */
describe("uttrekkets sporbarhetssperre bruker de samme reglene", () => {
  class Completer implements MemoryExtractionCompleter {
    constructor(private readonly content: string) {}
    async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
      return { text: "", structured_output: { candidates: [{ type: "semantic", subject: "lev.konto", content: this.content, confidence: 0.9, keywords: [], importance: 5, event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: [] }] } };
    }
  }
  const identity = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d" } as unknown as IdentityContext;
  const reason = async (content: string, text: string): Promise<string | undefined> => (await new LlmExtractionAdapter(new Completer(content)).extract(text, identity, "trusted", []))[0]?.quarantine_reason;

  it("tall eieren ikke skrev -> karantenegrunn; tallet eieren skrev -> ingen", async () => {
    const text = "Vi har leverandøren Nordlys som fakturerer månedlig, kontoen er 1234.56.78901";
    expect(await reason("Leverandøren Nordlys fakturerer månedlig til 99999999999", text)).toBe("untraced_to_owner_text");
    expect(await reason("Leverandøren Nordlys fakturerer månedlig til 1234 56 78901", text)).toBeUndefined();
  });
});
