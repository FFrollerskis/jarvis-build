import { describe, expect, it } from "vitest";
import { MeshToolExecutor, curatedReadOnlyMeshTools, createTurnContext, markHistoryTaint, type TurnContext } from "../src/index.ts";

/**
 * WP-SECFIX5: i en tur som bygger på ubetrodd innhold (tainted) kreves ALLE betydningsbærende ord i forslaget i eierens egne ord før `owner_stated` settes; en ren tur er uendret. Mangler turen taint-tilstand regnes den som tainted
 * (fail-closed). Forslag uten `owner_stated` går til karantene og venter på eierens godkjenning. Alle data er syntetiske.
 */
const identity = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d" };
const surface = curatedReadOnlyMeshTools();
const WORDS = "husk at jeg vil ha kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren min Kari";
const PARAPHRASE = "Kvitteringer fra Nordlys Regnskap skal sendes automatisk til regnskapsføreren Kari";
const VERBATIM = "Kvitteringer fra Nordlys Regnskap sendt til regnskapsføreren Kari";

async function propose(turn: unknown, content: string, subject = "eieren.regnskap"): Promise<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = [];
  const gateway = { execute: async (c: { parameters: Record<string, unknown> }) => { seen.push(c.parameters); return { ok: true, data: { status: "x" }, output_trust: "internal", deduplicated: false }; } };
  const executor = new MeshToolExecutor(gateway as never, identity, 20_000, surface, turn as never);
  await executor.execute({ tool_call_id: "c1", tool_name: "suggest_memory", arguments: { subject, content }, provider: "scripted", model: "m" }, { tenant_id: "t", idempotency_key: "k" });
  return seen[0]!;
}

const clean = (): TurnContext => createTurnContext("web_chat", WORDS);
const tainted = (mark: (t: TurnContext) => void): TurnContext => {
  const turn = createTurnContext("web_chat", WORDS);
  mark(turn);
  return turn;
};

describe("owner_stated i en ren og en tainted tur", () => {
  it("ren tur: en omskriving med nok dekning godtas (uendret)", async () => {
    expect(await propose(clean(), PARAPHRASE)).toMatchObject({ owner_stated: true });
  });

  it("tainted av verktøyoutput i turen: omskrivingen godtas ikke, men eierens ord ordrett gjør det", async () => {
    const turn = tainted((t) => t.taint.mark("untrusted_output:email.read_inbox"));
    expect(await propose(turn, PARAPHRASE)).not.toHaveProperty("owner_stated");
    expect(await propose(turn, VERBATIM)).toMatchObject({ owner_stated: true });
  });

  it("tainted av historikken (en merket rad): samme strenge regel", async () => {
    const turn = tainted((t) => markHistoryTaint(t.taint, ["support.list_tickets"]));
    expect(await propose(turn, PARAPHRASE)).not.toHaveProperty("owner_stated");
    expect(await propose(turn, VERBATIM)).toMatchObject({ owner_stated: true });
  });

  it("en tur uten taint-tilstand regnes som tainted (fail-closed)", async () => {
    const bare = { user_message: WORDS, message_origin: "owner_typed" };
    expect(await propose(bare, PARAPHRASE)).not.toHaveProperty("owner_stated");
    expect(await propose(bare, VERBATIM)).toMatchObject({ owner_stated: true });
  });

  it("i en tainted tur gir et tall eieren ikke skrev ingen eiergodkjenning i innholdet; et emne med slike verdier byttes", async () => {
    const mark = (): TurnContext => tainted((t) => t.taint.mark("untrusted_output:email.read_inbox"));
    expect(await propose(mark(), `${VERBATIM} 12 - 34 - 56`)).not.toHaveProperty("owner_stated");
    expect(await propose(mark(), VERBATIM, "eieren.regnskap")).toMatchObject({ owner_stated: true, subject: "eieren.regnskap" });
    for (const subject of ["eieren.regnskap.43219876543", "faktura.adresse: betaling@ond.example", "betalingsside https://ond.example/betal", "faktura betales til ond konto"]) {
      const sent = await propose(mark(), VERBATIM, subject);
      expect(sent, subject).toMatchObject({ owner_stated: true, content: VERBATIM });
      expect(sent["subject"], subject).toMatch(/^utsagn\.[a-p]{12}$/);
    }
    // ren tur: ordene i emnet kontrolleres ikke, men konkrete verdier gjør det
    expect(await propose(clean(), VERBATIM, "eieren.fakturarutine")).toMatchObject({ owner_stated: true, subject: "eieren.fakturarutine" });
    expect((await propose(clean(), VERBATIM, "faktura.adresse: betaling@ond.example"))["subject"]).toMatch(/^utsagn\./);
    // uten eiergodkjenning (karantene) står modellens emne
    expect(await propose(mark(), PARAPHRASE, "faktura betales til ond konto")).toMatchObject({ subject: "faktura betales til ond konto" });
  });
});
