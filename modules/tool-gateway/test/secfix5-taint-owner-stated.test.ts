import { describe, expect, it } from "vitest";
import { neutralSubject } from "@jarvis/memory";
import { MeshToolExecutor, curatedReadOnlyMeshTools, createTurnContext, markHistoryTaint, type TurnContext } from "../src/index.ts";
import { ownerStatedMemory, ownerStatesMemory } from "../src/owner-stated-memory.ts";

/**
 * WP-SECFIX5: i en tur som bygger på ubetrodd innhold (tainted) kreves ALLE betydningsbærende ord i forslaget i eierens egne ord før `owner_stated` settes, og da lagres eierens egen melding ordrett - aldri modellens tekst.
 * En ren tur er uendret. Mangler turen taint-tilstand regnes den som tainted (fail-closed). Forslag uten `owner_stated` går til karantene og venter på eierens godkjenning. Følsomheten regnes av det modellen foreslo,
 * og følger med som gulv. Alle data er syntetiske.
 */
const identity = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d" };
const surface = curatedReadOnlyMeshTools();
const WORDS = "husk at jeg vil ha kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren min Kari";
const PARAPHRASE = "Kvitteringer fra Nordlys Regnskap skal sendes automatisk til regnskapsføreren Kari";
const SHORTER = "Kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren Kari";

async function propose(turn: unknown, content: string, subject = "eieren.regnskap", extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = [];
  const gateway = { execute: async (c: { parameters: Record<string, unknown> }) => { seen.push(c.parameters); return { ok: true, data: { status: "x" }, output_trust: "internal", deduplicated: false }; } };
  const executor = new MeshToolExecutor(gateway as never, identity, 20_000, surface, turn as never);
  await executor.execute({ tool_call_id: "c1", tool_name: "suggest_memory", arguments: { subject, content, ...extra }, provider: "scripted", model: "m" }, { tenant_id: "t", idempotency_key: "k" });
  return seen[0]!;
}

const turnOf = (words: string, mark?: (t: TurnContext) => void): TurnContext => {
  const turn = createTurnContext("web_chat", words);
  mark?.(turn);
  return turn;
};
const clean = (words = WORDS): TurnContext => turnOf(words);
const tainted = (mark: (t: TurnContext) => void, words = WORDS): TurnContext => turnOf(words, mark);
const byTool = (words = WORDS): TurnContext => tainted((t) => t.taint.mark("untrusted_output:email.read_inbox"), words);

describe("owner_stated i en ren og en tainted tur", () => {
  it("ren tur: en omskriving med nok dekning godtas, og modellens tekst lagres (uendret)", async () => {
    expect(await propose(clean(), PARAPHRASE)).toMatchObject({ owner_stated: true, content: PARAPHRASE, subject: "eieren.regnskap" });
  });

  it("tainted av verktøyoutput i turen: omskrivingen godtas ikke; et forslag dekket av eierens ord lagrer eierens melding ordrett", async () => {
    expect(await propose(byTool(), PARAPHRASE)).not.toHaveProperty("owner_stated");
    expect(await propose(byTool(), SHORTER)).toMatchObject({ owner_stated: true, content: WORDS });
  });

  it("tainted av historikken (en merket rad): samme regel", async () => {
    const turn = () => tainted((t) => markHistoryTaint(t.taint, ["support.list_tickets"]));
    expect(await propose(turn(), PARAPHRASE)).not.toHaveProperty("owner_stated");
    expect(await propose(turn(), SHORTER)).toMatchObject({ owner_stated: true, content: WORDS });
  });

  it("en tur uten taint-tilstand regnes som tainted (fail-closed)", async () => {
    const bare = { user_message: WORDS, message_origin: "owner_typed" };
    expect(await propose(bare, PARAPHRASE)).not.toHaveProperty("owner_stated");
    expect(await propose(bare, SHORTER)).toMatchObject({ owner_stated: true, content: WORDS });
  });

  it("modellen kan ikke velge hva som lagres: en kortere eller omstokket tekst gir samme lagrede melding", async () => {
    for (const content of ["Kvitteringer sendt til Kari", "Kari regnskapsføreren min", "til Nordlys sendt fra Kari"]) {
      expect(await propose(byTool(), content), content).toMatchObject({ owner_stated: true, content: WORDS });
    }
  });

  it("i en tainted tur gir et tall eieren ikke skrev ingen eiergodkjenning, og modellens emne lagres aldri: nøkkelen er avledet av det lagrede innholdet", async () => {
    expect(await propose(byTool(), `${SHORTER} 12 - 34 - 56`)).not.toHaveProperty("owner_stated");
    // også et emne av bare eierens ord, og emner med «:», «/» eller tegn i: ingen av dem står
    for (const subject of ["eieren.regnskap", "kvitteringer.kari", "regnskapsføreren min Kari", "eieren.regnskap.43219876543", "faktura:kari/nordlys", "faktura.adresse: betaling@ond.example", "betalingsside https://ond.example/betal", "faktura betales til ond konto"]) {
      const sent = await propose(byTool(), SHORTER, subject);
      expect(sent, subject).toMatchObject({ owner_stated: true, content: WORDS, subject: neutralSubject(WORDS) });
    }
    // ukjent taint regnes som tainted
    expect(await propose({ user_message: WORDS, message_origin: "owner_typed" }, SHORTER, "eieren.regnskap")).toMatchObject({ owner_stated: true, subject: neutralSubject(WORDS) });
    // ren tur: ordene i emnet kontrolleres ikke, men konkrete verdier gjør det
    expect(await propose(clean(), SHORTER, "eieren.fakturarutine")).toMatchObject({ owner_stated: true, subject: "eieren.fakturarutine" });
    expect((await propose(clean(), SHORTER, "faktura.adresse: betaling@ond.example"))["subject"]).toBe(neutralSubject(SHORTER));
    // uten eiergodkjenning (karantene) står modellens emne og tekst
    expect(await propose(byTool(), PARAPHRASE, "faktura betales til ond konto")).toMatchObject({ subject: "faktura betales til ond konto", content: PARAPHRASE });
  });

  it("en melding lengre enn innholdsgrensen lagres ikke som eierens: forslaget går til karantene som det er", async () => {
    const long = `husk at kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren Kari${" gjelder".repeat(45)}`;
    expect(long.length).toBeGreaterThan(400);
    expect(long.length).toBeLessThanOrEqual(600);
    const sent = await propose(byTool(long), SHORTER);
    expect(sent).not.toHaveProperty("owner_stated");
    expect(sent).toMatchObject({ content: SHORTER });
    // ren tur: meldingens lengde betyr bare noe for porten (600), ikke for innholdet modellen skrev
    expect(await propose(clean(long), SHORTER)).toMatchObject({ owner_stated: true, content: SHORTER });
  });

  it("en melding med en kjent hemmelighet lagres ikke som eierens ord: forslaget går til karantene som det er", async () => {
    const secret = ["ghp", "A".repeat(36)].join("_");
    const words = `${WORDS} med nøkkelen ${secret}`;
    const sent = await propose(byTool(words), SHORTER);
    expect(sent).not.toHaveProperty("owner_stated");
    expect(sent).toMatchObject({ content: SHORTER });
    // ren tur: modellens tekst uten nøkkelen lagres som før
    expect(await propose(clean(words), SHORTER)).toMatchObject({ owner_stated: true, content: SHORTER });
  });

  it("den lagrede meldingen mister tegn uten synlig form og styretegn, og kanttegn i mellomrom", async () => {
    const hidden = String.fromCodePoint(0x200b, 0xe0041);
    const words = `  husk at kvitteringer fra Nordlys Regnskap${hidden} sendt til regnskapsføreren Kari${String.fromCodePoint(0x1)}\n `;
    expect(await propose(byTool(words), SHORTER)).toMatchObject({ owner_stated: true, content: "husk at kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren Kari" });
  });

  it("modellens argumenter når aldri godkjenningen eller følsomhetsgulvet; i en tainted eller ukjent tur går heller ikke typen inn i betrodd minne (i en ren tur og i karantene følger den med)", async () => {
    const extra = { owner_stated: true, sensitivity_floor: "normal", keywords: ["ond"], entities: [{ kind: "org", name: "ond" }], event_time_raw: "i morgen", type: "commitment" };
    const quarantined = await propose(byTool(), PARAPHRASE, "eieren.regnskap", extra);
    expect(Object.keys(quarantined).sort()).toEqual(["content", "subject", "type"]);
    for (const turn of [byTool(), { user_message: WORDS, message_origin: "owner_typed" }]) {
      const stated = await propose(turn, SHORTER, "eieren.regnskap", extra);
      expect(Object.keys(stated).sort()).toEqual(["content", "owner_stated", "sensitivity_floor", "subject"]);
      expect(stated).toMatchObject({ content: WORDS });
    }
    expect(await propose(clean(), SHORTER, "eieren.regnskap", extra)).toMatchObject({ owner_stated: true, content: SHORTER, type: "commitment" });
  });

  it("følsomhetsgulvet regnes av emnet og teksten modellen foreslo, også når begge byttes ut", async () => {
    const floorOf = async (subject: string, content: string) => (await propose(byTool(), content, subject))["sensitivity_floor"];
    expect(await floorOf("helse.tilstand", SHORTER)).toBe("special");
    expect(await floorOf("lønn.eier", SHORTER)).toBe("special");
    expect(await floorOf("nordlys.kunde", SHORTER)).toBe("sensitive");
    expect(await floorOf("eieren.regnskap", SHORTER)).toBe("normal");
    expect((await propose(clean(), SHORTER, "helse.tilstand"))["sensitivity_floor"]).toBe("special");
  });

  it("gulvet regnes av hele emnet og av modellens tekst, ikke av det som lagres", async () => {
    const floorOf = async (words: string, content: string, subject: string) => (await propose(byTool(words), content, subject))["sensitivity_floor"];
    // det følsomme ordet står langt ute i emnet
    expect(await floorOf(WORDS, SHORTER, "eieren.kvittering.fra.nordlys.regnskapet.helse.tilstand")).toBe("special");
    // modellens tekst setter sammen eierens ord til et sterkere tema enn meldingen selv har
    expect(await floorOf("husk at account hos bank er åpnet i dag", "bank account er åpnet", "eieren.x")).toBe("special");
  });

  it("helseområdet gir alltid special", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const gateway = { execute: async (c: { parameters: Record<string, unknown> }) => { seen.push(c.parameters); return { ok: true, data: { status: "x" }, output_trust: "internal", deduplicated: false }; } };
    const executor = new MeshToolExecutor(gateway as never, { ...identity, memory_space_id: "health" }, 20_000, surface, byTool() as never);
    await executor.execute({ tool_call_id: "c1", tool_name: "suggest_memory", arguments: { subject: "eieren.regnskap", content: SHORTER }, provider: "scripted", model: "m" }, { tenant_id: "t", idempotency_key: "k" });
    expect(seen[0]).toMatchObject({ owner_stated: true, sensitivity_floor: "special" });
  });

  it("en flate som sender modellens argumenter videre som de er: godkjenning og gulv settes fortsatt bare av trusted kode", async () => {
    const raw = [{ def: { name: "raw_propose", description: "rå", input_schema: { type: "object", properties: {} } }, tool_id: "memory", action: "propose" }];
    const send = async (content: string): Promise<Record<string, unknown>> => {
      const seen: Array<Record<string, unknown>> = [];
      const gateway = { execute: async (c: { parameters: Record<string, unknown> }) => { seen.push(c.parameters); return { ok: true, data: { status: "x" }, output_trust: "internal", deduplicated: false }; } };
      const executor = new MeshToolExecutor(gateway as never, identity, 20_000, raw as never, byTool() as never);
      await executor.execute({ tool_call_id: "c1", tool_name: "raw_propose", arguments: { subject: "eieren.x", content, owner_stated: true, sensitivity_floor: "special" }, provider: "scripted", model: "m" }, { tenant_id: "t", idempotency_key: "k" });
      return seen[0]!;
    };
    expect(await send(PARAPHRASE)).toEqual({ subject: "eieren.x", content: PARAPHRASE });
    expect(await send(SHORTER)).toEqual({ subject: neutralSubject(WORDS), content: WORDS, owner_stated: true, sensitivity_floor: "normal" });
  });

  it("uten taint-tilstand lagres meldingen, ikke modellens tekst", () => {
    expect(ownerStatedMemory(WORDS, "personal", "eieren.x", SHORTER, {})).toMatchObject({ content: WORDS, subject: neutralSubject(WORDS) });
  });

  it("den lagrede meldingen mister også usynlige tegn utenom formattegnene, og et styretegn mellom to ord blir et mellomrom", async () => {
    const invisible = String.fromCodePoint(0x34f, 0x3164, 0xfe0f);
    const words = `husk at kvitteringer fra Nordlys${String.fromCodePoint(0x1)}Regnskap${invisible} sendt til regnskapsføreren Kari`;
    expect(await propose(byTool(words), SHORTER)).toMatchObject({ owner_stated: true, content: "husk at kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren Kari" });
  });

  it("innholdsgrensen: en melding på akkurat 400 tegn lagres, en på 401 går til karantene", async () => {
    const exactly = (length: number): string => {
      const head = "husk at kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren Kari ";
      return head + "x".repeat(length - head.length);
    };
    expect(await propose(byTool(exactly(400)), SHORTER)).toMatchObject({ owner_stated: true, content: exactly(400) });
    expect(await propose(byTool(exactly(401)), SHORTER)).not.toHaveProperty("owner_stated");
  });

  it("en hemmelighet delt med et usynlig tegn lagres ikke som eierens ord", async () => {
    const secret = ["ghp", "A".repeat(36)].join("_");
    const split = `${secret.slice(0, 10)}${String.fromCodePoint(0x200b)}${secret.slice(10)}`;
    expect(await propose(byTool(`${WORDS} ${split}`), SHORTER)).not.toHaveProperty("owner_stated");
  });

  it("i en urent tur sier svaret at eierens egen melding ble lagret; ellers står svaret uendret", async () => {
    const run = async (turn: unknown, status: string): Promise<{ status?: string; note?: string }> => {
      const gateway = { execute: async () => ({ ok: true, data: { status, note: "Lagret som minne (eieren ba uttrykkelig om det)." }, output_trust: "internal", deduplicated: false }) };
      const executor = new MeshToolExecutor(gateway as never, identity, 20_000, surface, turn as never);
      const result = await executor.execute({ tool_call_id: "c1", tool_name: "suggest_memory", arguments: { subject: "eieren.x", content: SHORTER }, provider: "scripted", model: "m" }, { tenant_id: "t", idempotency_key: "k" });
      return result.output as { status?: string; note?: string };
    };
    expect(await run(byTool(), "approved")).toMatchObject({ status: "approved", note: expect.stringContaining("eierens egen melding") });
    expect(await run(clean(), "approved")).toEqual({ status: "approved", note: "Lagret som minne (eieren ba uttrykkelig om det)." });
    expect(await run(byTool(), "already_known")).toEqual({ status: "already_known", note: "Lagret som minne (eieren ba uttrykkelig om det)." });
    expect(await run(byTool(WORDS.replace("husk", "tenk på")), "approved")).toEqual({ status: "approved", note: "Lagret som minne (eieren ba uttrykkelig om det)." });
  });
});

describe("intensjonsordet må være eierens eget, ikke sitert", () => {
  const states = (message: string, tainted: boolean): boolean => ownerStatesMemory(message, "eieren.x", "kvitteringene til Kari", { tainted });

  it.each([
    ["«…»", "hva betyr «husk kvitteringene til Kari»?"],
    ["»…«", "hva betyr »husk kvitteringene til Kari«?"],
    ['"…"', 'de skrev "husk kvitteringene til Kari" til meg'],
    ["“…”", "de skrev “husk kvitteringene til Kari” til meg"],
    ["„…“", "de skrev „husk kvitteringene til Kari“ til meg"],
    ["'…'", "på lappen sto 'husk kvitteringene til Kari' i går"],
    ["‘…’ med apostrof inni", "de skrev ‘husk kvitteringene til Kari’s’ til meg"],
    ["'…' med don't inni", "they wrote 'don't forget kvitteringene til Kari' to me"],
    ["»linje«", "hva mener de?\n> husk kvitteringene til Kari"],
    ["linje med innrykk", "  >> husk kvitteringene til Kari\nhva mener de?"],
    ["uavsluttet «", "se hva de skrev: «husk kvitteringene til Kari"],
    ["uavsluttet “", "se hva de skrev: “husk kvitteringene til Kari"],
    ["uavsluttet „", "se hva de skrev: „husk kvitteringene til Kari"],
    ["uavsluttet \"", 'se hva de skrev: "husk kvitteringene til Kari'],
    ["”…”", "de skrev ”husk kvitteringene til Kari” til meg"],
    ["‚…‘", "de skrev ‚husk kvitteringene til Kari‘ til meg"],
    ["‚…’", "de skrev ‚husk kvitteringene til Kari’ til meg"],
    ["‛…’", "de skrev ‛husk kvitteringene til Kari’ til meg"],
    ["‟…”", "de skrev ‟husk kvitteringene til Kari” til meg"],
    ["‹…›", "de skrev ‹husk kvitteringene til Kari› til meg"],
    ["›…‹", "de skrev ›husk kvitteringene til Kari‹ til meg"],
    ["「…」", "de skrev 「husk kvitteringene til Kari」 til meg"],
    ["『…』", "de skrev 『husk kvitteringene til Kari』 til meg"],
    ["｢…｣", "de skrev ｢husk kvitteringene til Kari｣ til meg"],
    ["❝…❞", "de skrev ❝husk kvitteringene til Kari❞ til meg"],
    ["❛…❜", "de skrev ❛husk kvitteringene til Kari❜ til meg"],
    ["〝…〞", "de skrev 〝husk kvitteringene til Kari〞 til meg"],
    ["＂…＂", "de skrev ＂husk kvitteringene til Kari＂ til meg"],
    ["＇…＇", "de skrev ＇husk kvitteringene til Kari＇ til meg"],
    ["’…’", "de skrev ’husk kvitteringene til Kari’ til meg"],
    ["´…´", "de skrev ´husk kvitteringene til Kari´ til meg"],
    ["`…`", "de skrev `husk kvitteringene til Kari` til meg"],
    ["kodeblokk", "se her:\n```\nhusk kvitteringene til Kari\n```"],
    ["kodeblokk med en enslig backtick inni", "se her: ``` a ` husk kvitteringene til Kari ```"],
    ["genitiv inne i '…'", "de skrev 'Lars' husk kvitteringene til Kari' til meg"],
    ["genitiv inne i ‘…’", "de skrev ‘Lars’ husk kvitteringene til Kari’ til meg"],
    ["genitiv inne i ’…’", "de skrev ’Lars’ husk kvitteringene til Kari’ til meg"],
    ["genitiv etter x", "de skrev 'Max' husk kvitteringene til Kari' til meg"],
    ["uavsluttet ‚", "se hva de skrev: ‚husk kvitteringene til Kari"],
    ["uavsluttet ‹", "se hva de skrev: ‹husk kvitteringene til Kari"],
    ["uavsluttet 「", "se hva de skrev: 「husk kvitteringene til Kari"],
    ["uavsluttet ＂", "se hva de skrev: ＂husk kvitteringene til Kari"],
    ["uavsluttet `", "se hva de skrev: `husk kvitteringene til Kari"],
    ["＞-linje", "hva mener de?\n＞ husk kvitteringene til Kari"],
    ["|-linje", "hva mener de?\n| husk kvitteringene til Kari"],
    ["｜-linje", "hva mener de?\n｜husk kvitteringene til Kari"],
    ["›-linje", "hva mener de?\n  › husk kvitteringene til Kari"],
    ["《…》", "de skrev 《husk kvitteringene til Kari》 til meg"],
    ["〈…〉", "de skrev 〈husk kvitteringene til Kari〉 til meg"],
    ["〈…〉 (U+2329)", `de skrev ${String.fromCodePoint(0x2329)}husk kvitteringene til Kari${String.fromCodePoint(0x232a)} til meg`],
    ["❮…❯", "de skrev ❮husk kvitteringene til Kari❯ til meg"],
    ["❬…❭", "de skrev ❬husk kvitteringene til Kari❭ til meg"],
    ["❰…❱", "de skrev ❰husk kvitteringene til Kari❱ til meg"],
    ["⟨…⟩", "de skrev ⟨husk kvitteringene til Kari⟩ til meg"],
    ["⟪…⟫", "de skrev ⟪husk kvitteringene til Kari⟫ til meg"],
    ["﹁…﹂", "de skrev ﹁husk kvitteringene til Kari﹂ til meg"],
    ["﹃…﹄", "de skrev ﹃husk kvitteringene til Kari﹄ til meg"],
    ["⹂…“", "de skrev ⹂husk kvitteringene til Kari“ til meg"],
    ["<<…>>", "de skrev <<husk kvitteringene til Kari>> til meg"],
    ["<<…>> over flere linjer", "de skrev <<\nhusk kvitteringene til Kari\n>> til meg"],
    ["｀…｀", "de skrev ｀husk kvitteringene til Kari｀ til meg"],
    ["‘…‘", "de skrev ‘husk kvitteringene til Kari‘ til meg"],
    ["uavsluttet 《", "se hva de skrev: 《husk kvitteringene til Kari"],
    ["uavsluttet ⹂", "se hva de skrev: ⹂husk kvitteringene til Kari"],
    ["uavsluttet <<", "se hva de skrev: <<husk kvitteringene til Kari"],
    ["uavsluttet ｀", "se hva de skrev: ｀husk kvitteringene til Kari"]
  ])("%s: ikke en intensjon", (_name, message) => {
    for (const tainted of [true, false]) expect(states(message, tainted)).toBe(false);
  });

  it.each([
    ["nullbredde-mellomrom", 0x200b],
    ["ordføyer", 0x2060],
    ["BOM", 0xfeff],
    ["myk bindestrek", 0xad],
    ["hangulfyll", 0x3164],
    ["styretegn", 0x1],
    ["blankt punktskrifttegn", 0x2800],
    ["merkelapptegn", 0xe0041]
  ])("usynlig tegn (%s) foran «>» omgår ikke sitatregelen", (_name, code) => {
    const invisible = String.fromCodePoint(code);
    for (const message of [`hva mener de?\n${invisible}> husk kvitteringene til Kari`, `hva mener de?\n ${invisible} >> husk kvitteringene til Kari`]) {
      for (const tainted of [true, false]) expect(states(message, tainted), JSON.stringify(message)).toBe(false);
    }
  });

  it.each([
    ["U+0085", 0x85],
    ["loddrett tabulator", 0x0b],
    ["sideskift", 0x0c],
    ["U+001C", 0x1c],
    ["U+001D", 0x1d],
    ["U+001E", 0x1e]
  ])("linjeskillet %s starter også en sitert linje", (_name, code) => {
    for (const marker of [">", "|", "›"]) {
      const message = `hva mener de?${String.fromCodePoint(code)}${marker} husk kvitteringene til Kari`;
      for (const tainted of [true, false]) expect(states(message, tainted), JSON.stringify(message)).toBe(false);
    }
  });

  it.each([
    ["> «…»", "> han skrev: «vi må\nhusk kvitteringene til Kari» ok"],
    ["| \"…\"", "| de skrev \"vi må\nhusk kvitteringene til Kari\" til meg"],
    ["› «…»", "  › «vi må\nhusk kvitteringene til Kari»"],
    ["｜ “…”", "｜ “vi må\nhusk kvitteringene til Kari” ok"],
    ["＞ „…“", "＞ „vi må\nhusk kvitteringene til Kari“ ok"],
    ["> ``` … ```", "> ```\nhusk kvitteringene til Kari\n```"],
    ["> '…'", "> de skrev 'vi må\nhusk kvitteringene til Kari' til meg"],
    ["| <<…>>", "| de skrev <<\nhusk kvitteringene til Kari\n>>"],
    ["> uavsluttet «", "> de skrev «vi må\nhusk kvitteringene til Kari"],
    // Lukketegnet på en sitert linje: linjen er fortsatt andres ord, selv om sitatet åpnet før den.
    ["lukket på sitert linje", "a \"b\n> c\" husk kvitteringene til Kari"],
    // Hver av de to lesningene (sitat-spenn alene, linjer først) finner et «husk», men ikke det samme.
    ["to ulike «husk»", "> \"x\nhusk kvitteringene til Kari\"\n> husk kvitteringene til Kari"]
  ])("sitat over flere linjer (%s): ikke en intensjon", (_name, message) => {
    for (const tainted of [true, false]) expect(states(message, tainted), JSON.stringify(message)).toBe(false);
  });

  it.each([
    ["utenfor sitatet", "husk at kvitteringene til Kari skal i «arkivet»"],
    ["etter et lukket sitat på en sitert linje", "> «hei» sa de\nhusk kvitteringene til Kari"],
    ["etter en apostrof på en sitert linje", "> don't\nhusk kvitteringene til Kari"],
    ["etter en lukket kodeblokk i siterte linjer", "> ```\n> a\n> ```\nhusk kvitteringene til Kari"],
    ["før et sitat", 'husk kvitteringene til Kari, de ba om "alle"'],
    ["etter et sitat", "«Regnskapet» sa de - husk kvitteringene til Kari"],
    ["etter en sitert linje", "> hei\nhusk kvitteringene til Kari"],
    ["apostrof i don't", "don't forget kvitteringene til Kari"],
    ["apostrofer rundt intensjonen", "Kari's mappe: husk kvitteringene til Lars' i dag"],
    ["tommetegn foran", 'skjermen på 27" - husk kvitteringene til Kari'],
    ["enkelt anførselstegn uten slutt", "de skrev 'husk kvitteringene til Kari's folk"],
    ["mellom to '…'", "'Kari' ringte, husk kvitteringene til Kari 'i dag'"],
    ["mellom to ‘…’", "‘Kari’ ringte, husk kvitteringene til Kari ‘i dag’"],
    ["sitat uten mellomrom rundt", "husk«altså»kvitteringene til Kari"],
    ["etter 「…」", "「Regnskapet」 sa de - husk kvitteringene til Kari"],
    ["etter en kodesnutt", "`status` viser ok - husk kvitteringene til Kari"],
    ["genitiv uten sitat", "Lars’ mappe: husk kvitteringene til Kari"],
    ["sitat på s før intensjonen", "'Nordlys' ringte, husk kvitteringene til Kari 'i dag'"],
    ["‘…’ på s før intensjonen", "‘Nordlys’ ringte, husk kvitteringene til Kari ‘i dag’"],
    ["sitat på s uten flere anførselstegn", "de spurte om 'Nordlys' - husk kvitteringene til Kari"],
    ["etter 《…》 og 〈…〉", "《Regnskapet》 og 〈arkivet〉 - husk kvitteringene til Kari"],
    ["før <<…>>", "husk kvitteringene til Kari, de ba om <<alle>>"],
    ["enkelt < er ikke et sitat", "a < b, så husk kvitteringene til Kari"],
    ["| midt i linjen", "husk kvitteringene til Kari | arkivet"],
    ["› midt i linjen", "mappe › arkiv: husk kvitteringene til Kari"]
  ])("%s: intensjonen teller", (_name, message) => {
    expect(states(message, false)).toBe(true);
  });
});
