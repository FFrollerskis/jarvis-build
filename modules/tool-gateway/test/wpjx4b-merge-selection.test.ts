import { describe, expect, it } from "vitest";
import { allMeshTools, crmMergeToolDefinitions, firstWaveTools, resolveModelToolSurface, selectSurfaceTools, type SelectionOptions, type ToolGateway } from "../src/index.ts";

/**
 * WP-JX4b del a: hvilke meldinger tilbyr eieren sammenslåingsverktøyene. Utvalg er ikke autorisasjon, men uten utvalg kan modellen aldri be om handlingen - så eierens vanligste formuleringer må treffe.
 * «slå» ender på en ikke-ASCII bokstav, så en ordgrense (`\b`) etter det treffer aldri: imperativen «slå sammen» ble først ikke gjenkjent. Et sammenslåingsverb alene er for bredt: det kreves et CRM-ord
 * (kontakt, selskap, kunde, firma) eller «duplikat» nær verbet, eller en sammenslåingsforespørsel rett før.
 */
const definitions = firstWaveTools({}, { additionalTools: crmMergeToolDefinitions({ invoke: async () => ({ data: null }) }) });
const mappings = allMeshTools({ list: () => definitions } as unknown as ToolGateway);
const keysOf = (text: string, surface: "web_chat" | "telegram" | "voice" = "web_chat", options: SelectionOptions = {}): string[] =>
  selectSurfaceTools(surface, text, mappings, options).selected.map((m) => `${m.tool_id}.${m.action}`);
const selected = (text: string, surface: "web_chat" | "telegram" | "voice" = "web_chat", options: SelectionOptions = {}): string[] =>
  keysOf(text, surface, options).filter((key) => /duplicate|merge/.test(key)).sort();

const ALL = ["business.list_duplicate_candidates", "business.merge_records", "business.split_merge"];
const after = (previous: string): SelectionOptions => ({ recent_owner_messages: [previous] });

describe("WP-JX4b: utvalg av sammenslåingsverktøyene", () => {
  it.each([
    "slå sammen de to kontaktene",
    "Kan du slå disse to selskapene sammen?",
    "Slå sammen de to selskapene i duplikatlista",
    "Er det noen kontakter vi bør slå sammen?",
    "De to kundene må slås sammen i morgen",
    "slå sammen duplikatene",
    "sammenslåing av de to firmaene",
    "Del opp sammenslåingen",
    "Angre sammenslåingen",
    "Del opp igjen de to kontaktene",
    "Finnes det duplikater blant selskapene?",
    // Vanlige forespørsler uten annet domeneord, og «på»/«av» etter objektet (preposisjoner, ikke partikler til «slå»).
    "Finn duplikatene",
    "Finnes det noen duplikater?",
    "Vis duplikater",
    "Rydd opp i duplikatene",
    "Sjekk om vi har duplikater",
    "Slå de to kontaktene på listen sammen",
    "Slå de to kontaktene av samme person sammen",
    "Kan du rydde opp i duplikatene?",
    "Har vi duplikater?",
    "Du, finn duplikatene nå, takk"
  ])("«%s» tilbyr verktøyene", (text) => {
    expect(selected(text)).toEqual(ALL);
  });

  it.each([
    "slå på lyset i stua",
    "slå opp Alfa i kontaktene",
    "kan du telle sammen tallene?",
    "hva står i kalenderen i dag?",
    "del opp pizzaen",
    // Treffene gjennomgangen fant: et sammenslåings- eller delingsverb uten et CRM-objekt nær seg.
    "Slå av lyset i stua, vi skal spise sammen nå",
    "Slå på lyset på kjøkkenet så vi kan lage mat sammen",
    "Slå opp når vi har møte sammen med revisoren",
    "slå sammen de to branchene og lage en pull request",
    "Finn duplikate filer i Drive",
    "Slett duplikate kalenderhendelser",
    "dele utgiftene opp igjen, sjekk Vipps",
    "Splitt regningen opp igjen i kalenderen",
    "slå på lyset, vi skal sitte sammen",
    "det slår oss ikke at vi er sammen",
    "Send en e-post til kunden om at vi slår sammen avtalene",
    "Jeg slo av alarmen sammen med naboen",
    "Del avtalen om sammenslåingen med revisoren",
    "slå opp de kontaktene vi har sammen med Alfa",
    // «duplikat» om noe annet, og partikler rett etter verbet eller foran «og».
    "Finn duplikatene i Drive",
    "Finn duplikatene i regnearket",
    "Kalenderen har duplikater",
    "Lag et duplikat av nøkkelen",
    "slå kontakten av og lag mat sammen",
    "Slå et slag for kunden vår",
    "Slå opp kunden og sett dere sammen",
    "slå på lyset hos kunden så vi sitter sammen",
    "slå nå på lyset hos kunden så vi sitter sammen",
    "slå kontakten av sammen med naboen",
    "slå kontakten av, vi sitter sammen",
    "Det slår meg at kunden og vi hører sammen",
    "Notatet om å finne duplikater",
    // Uten CRM-ord og uten en forrige sammenslåingsforespørsel.
    "Slå sammen Alfa og Beta",
    "Vi slår dem sammen"
  ])("«%s» tilbyr ingen av dem", (text) => {
    expect(selected(text)).toEqual([]);
  });

  it.each(["Slå sammen Alfa og Beta", "Vi slår dem sammen", "Har du slått dem sammen?", "Del opp igjen de to", "Ja, del dem opp igjen"])("oppfølging «%s» virker etter en sammenslåingsforespørsel", (text) => {
    expect(selected(text, "web_chat", after("finnes det duplikater blant kontaktene?"))).toEqual(ALL);
    expect(selected(text, "web_chat", after("hva står i kalenderen i dag?"))).toEqual([]);
  });

  it.each([
    ["Slå dem sammen", "Finn kontaktene som heter Ola"],
    ["Slå sammen de to", "Finn Ola Nordmann i kontaktene"],
    ["Ja, slå dem sammen", "vis kontaktene mine"],
    ["Slå begge sammen", "vis selskapene"],
    ["Ja, slå dem sammen", "Finn duplikatene"],
    ["Slå dem sammen til én", "vis kontaktene mine"]
  ])("oppfølging «%s» etter «%s» (et CRM-ord eller en duplikatforespørsel) tilbyr verktøyene", (text, previous) => {
    expect(selected(text, "web_chat", after(previous))).toEqual(ALL);
  });

  it.each([
    ["slå sammen de to branchene", "vis kontaktene mine"],
    ["slå de to møtene sammen", "vis kontaktene mine"],
    ["Slå dem sammen", "hva står i kalenderen i dag?"]
  ])("«%s» etter «%s» tilbyr ingen av dem", (text, previous) => {
    expect(selected(text, "web_chat", after(previous))).toEqual([]);
  });

  it("et bart «finn duplikatene» kommer i tillegg: tjenesten fra forrige melding arves fortsatt", () => {
    const keys = keysOf("Finn duplikatene", "web_chat", after("vis filene i Drive"));
    expect(keys).toEqual(expect.arrayContaining(ALL));
    expect(keys.some((k) => k.startsWith("drive.")), keys.join(",")).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    // Også oppfølgingen: tjenesten arves videre, og verktøyene fra den forrige forespørselen står bare én gang.
    const followup = keysOf("Slå dem sammen", "web_chat", { recent_owner_messages: ["vis filene i Drive", "Finn duplikatene"] });
    expect(followup).toEqual(expect.arrayContaining(ALL));
    expect(followup.some((k) => k.startsWith("drive.")), followup.join(",")).toBe(true);
    expect(new Set(followup).size).toBe(followup.length);
  });

  it("en sammenslåingsforespørsel tilbyr også oppslagene (radene og id-ene modellen trenger), rett etter sammenslåingsverktøyene", () => {
    const keys = keysOf("slå sammen de to kontaktene");
    expect(keys).toEqual(expect.arrayContaining([...ALL, "business.find_contacts", "business.find_companies"]));
    expect(keys.indexOf("business.find_contacts")).toBeLessThan(keys.indexOf("business.split_merge") + 3);
    expect(keysOf("Slå dem sammen", "web_chat", after("slå sammen de to kontaktene"))).toEqual(expect.arrayContaining(["business.find_contacts", "business.find_companies"]));
    // Uten sammenslåingsverktøyene (flagget av) er utvalget uendret: «slå sammen» alene tilbyr ikke oppslagene.
    const withoutFlag = allMeshTools({ list: () => firstWaveTools({}) } as unknown as ToolGateway);
    expect(selectSurfaceTools("web_chat", "slå sammen duplikatene", withoutFlag).selected.map((m) => m.action)).not.toContain("find_contacts");
  });

  it("på produksjonens flate er sammenslåing og oppdeling handlinger: de tilbys også uten et handlingsord, ikke bare ved arv", () => {
    const surface = resolveModelToolSurface({ list: () => definitions } as unknown as ToolGateway, { onlyRegistered: true, includeChatReadTier: true, includeChatActTier: true });
    expect(surface.find((m) => m.action === "merge_records")?.kind).toBe("act");
    const offered = (text: string, previous?: string): string[] =>
      selectSurfaceTools("web_chat", text, surface, previous === undefined ? {} : after(previous)).selected.map((m) => `${m.tool_id}.${m.action}`).filter((k) => /duplicate|merge/.test(k)).sort();
    expect(offered("Finn duplikatene")).toEqual(ALL);
    expect(offered("Ja, slå dem sammen", "Finn duplikatene")).toEqual(ALL);
    expect(offered("Har du slått dem sammen?", "Finn duplikatene")).toEqual(ALL);
    expect(offered("Slå dem sammen", "vis kontaktene mine")).toEqual(ALL);
    expect(offered("hva står i kalenderen i dag?", "vis kontaktene mine")).not.toContain("business.merge_records");
    // Et svar uten sammenslåingsord etter «finn duplikatene» arver lesingen av listen (skriveverktøyene krever et handlingsord, D-382).
    expect(offered("ja, gjør det", "Finn duplikatene")).toEqual(["business.list_duplicate_candidates"]);
  });

  it("tale får dem aldri, uansett formulering", () => {
    expect(selected("Slå sammen de to kontaktene", "voice")).toEqual([]);
  });

  it("modellen har ingen idempotensnøkkel å sette: skjemaene avviser den", () => {
    const schemas = crmMergeToolDefinitions({ invoke: async () => ({ data: null }) });
    const names = { source_name: "A", target_name: "B" };
    const inputs: Array<[string, Record<string, unknown>]> = [
      ["merge_records", { tenant_id: "t", entity_type: "company", source_id: "a", target_id: "b", ...names }],
      ["split_merge", { tenant_id: "t", merge_id: "m", ...names }]
    ];
    for (const [action, input] of inputs) {
      const schema = schemas.find((d) => d.action === action)!.input_schema;
      expect(schema.safeParse(input).success, action).toBe(true);
      expect(schema.safeParse({ ...input, idempotency_key: "nokkel-1234" }).success, action).toBe(false);
    }
  });

  it("listen over duplikatforslag er ubetrodd tekst (navn og adresser kan komme fra importerte kilder)", () => {
    const list = crmMergeToolDefinitions({ invoke: async () => ({ data: null }) }).find((d) => d.action === "list_duplicate_candidates")!;
    expect(list.output_trust).toBe("untrusted");
  });
});
