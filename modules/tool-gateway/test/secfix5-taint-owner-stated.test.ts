import { describe, expect, it } from "vitest";
import { neutralSubject } from "@jarvis/memory";
import { MeshToolExecutor, curatedReadOnlyMeshTools, createTurnContext, markHistoryTaint, type TurnContext } from "../src/index.ts";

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

  it("i en tainted tur gir et tall eieren ikke skrev ingen eiergodkjenning; et emne med slike verdier byttes, avledet av det lagrede innholdet", async () => {
    expect(await propose(byTool(), `${SHORTER} 12 - 34 - 56`)).not.toHaveProperty("owner_stated");
    expect(await propose(byTool(), SHORTER, "eieren.regnskap")).toMatchObject({ owner_stated: true, subject: "eieren.regnskap" });
    for (const subject of ["eieren.regnskap.43219876543", "faktura.adresse: betaling@ond.example", "betalingsside https://ond.example/betal", "faktura betales til ond konto"]) {
      const sent = await propose(byTool(), SHORTER, subject);
      expect(sent, subject).toMatchObject({ owner_stated: true, content: WORDS, subject: neutralSubject(WORDS) });
    }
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

  it("modellens argumenter når aldri godkjenningen eller følsomhetsgulvet, og bare typen følger med av øvrige felt", async () => {
    const extra = { owner_stated: true, sensitivity_floor: "normal", keywords: ["ond"], entities: [{ kind: "org", name: "ond" }], event_time_raw: "i morgen", type: "preference" };
    const quarantined = await propose(byTool(), PARAPHRASE, "eieren.regnskap", extra);
    expect(Object.keys(quarantined).sort()).toEqual(["content", "subject", "type"]);
    const stated = await propose(byTool(), SHORTER, "eieren.regnskap", extra);
    expect(Object.keys(stated).sort()).toEqual(["content", "owner_stated", "sensitivity_floor", "subject", "type"]);
    expect(stated).toMatchObject({ content: WORDS, type: "preference" });
  });

  it("følsomhetsgulvet regnes av emnet og teksten modellen foreslo, også når begge byttes ut", async () => {
    const floorOf = async (subject: string, content: string) => (await propose(byTool(), content, subject))["sensitivity_floor"];
    expect(await floorOf("helse.tilstand", SHORTER)).toBe("special");
    expect(await floorOf("lønn.eier", SHORTER)).toBe("special");
    expect(await floorOf("nordlys.kunde", SHORTER)).toBe("sensitive");
    expect(await floorOf("eieren.regnskap", SHORTER)).toBe("normal");
    expect((await propose(clean(), SHORTER, "helse.tilstand"))["sensitivity_floor"]).toBe("special");
  });
});
