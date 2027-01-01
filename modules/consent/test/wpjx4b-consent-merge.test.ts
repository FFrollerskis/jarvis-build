import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BusinessMergeService } from "@jarvis/business";
import { withMemoryTransaction } from "@jarvis/memory";
import { ConsentEnforcementService, ConsentService, recordSplitRestrictions, type ConsentDecisionState, type ProcessingDecisionOutcome } from "../src/index.ts";
import { OWNER, seedContact, seedTenant, startMergeDb, type MergeDb } from "../../business/test/support/merge-db.ts";

/**
 * WP-JX4b del a: samtykke over merge-gruppen, mot EKTE Postgres som APP-ROLLE. Full matrise (hver kombinasjon av tilstander) for to og tre kontakter før sammenslåing, etter sammenslåing (samme svar uansett hvilken
 * id som spørres) og etter split (tilbake til egne beslutninger). Strengeste vinner og en sammenslåing gir aldri nytt samtykke. Ledger-drevet: uten sammenslåinger er svaret det gamle.
 */
type State = "none" | "granted" | "expired" | "denied" | "withdrawn";
const STATES: readonly State[] = ["none", "granted", "expired", "denied", "withdrawn"];
const SP = "business" as const;
const PURPOSE = "tracking" as const;
const RESTRICTIVE: readonly State[] = ["withdrawn", "denied", "expired"];

let db: MergeDb;
let consent: ConsentService;
let enforcement: ConsentEnforcementService;
let merge: BusinessMergeService;
const TENANT = "tenant-jx4b-consent";
let counter = 0;

beforeAll(async () => {
  db = await startMergeDb("consent");
  await seedTenant(db.admin, TENANT);
  consent = new ConsentService(db.app);
  enforcement = new ConsentEnforcementService(db.app, consent);
  merge = new BusinessMergeService(db.app, { recordSplitRestrictions });
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

async function record(contact: string, state: Exclude<State, "none">, tenant = TENANT): Promise<string> {
  const decision: ConsentDecisionState = state === "expired" ? "granted" : state;
  const row = await consent.recordConsentDecision(tenant, SP, {
    contact_id: contact, purpose: PURPOSE, state: decision, legal_basis: "consent", evidence: {}, policy_version: "v1", actor_person_id: OWNER,
    ...(state === "expired" ? { expires_at: "2020-01-01T00:00:00Z" } : {})
  });
  return row.decision_id;
}

async function contactWith(state: State, tenant = TENANT): Promise<{ id: string; name: string; decision: string | null }> {
  counter += 1;
  const id = `jx4b-cons-${counter}`;
  const name = `Kontakt ${counter}`;
  await seedContact(db.admin, tenant, id, { name });
  return { id, name, decision: state === "none" ? null : await record(id, state, tenant) };
}

type Member = Awaited<ReturnType<typeof contactWith>>;

const join = async (source: Member, target: Member, tenant = TENANT): Promise<string> =>
  (await merge.mergeRecords(tenant, SP, { entity_type: "contact", source_id: source.id, target_id: target.id, source_name: source.name, target_name: target.name }, { actor_person_id: OWNER })).merge_id;
const unjoin = async (mergeId: string, source: Member, target: Member): Promise<void> => {
  await merge.splitMerge(TENANT, SP, { merge_id: mergeId, source_name: source.name, target_name: target.name }, { actor_person_id: OWNER });
};

const outcome = async (contact: string): Promise<ProcessingDecisionOutcome> => (await consent.evaluateProcessingDecision(TENANT, SP, contact, PURPOSE)).outcome;
const inTransaction = (contact: string): Promise<ProcessingDecisionOutcome> =>
  withMemoryTransaction(db.app, TENANT, [SP], async (client) => (await consent.evaluateProcessingDecisionInTransaction(client, TENANT, contact, PURPOSE)).outcome);

/** Slik koden FØR sammenslåingen leser samtykke (tilbakerulling): kun kontaktens egne rader, nyeste først, uten ledgeren. */
async function olderCodeOutcome(contact: string, tenant = TENANT): Promise<ProcessingDecisionOutcome> {
  const { rows } = await db.admin.query(
    "SELECT state, expires_at FROM consent_decisions WHERE tenant_id = $1 AND contact_id = $2 AND purpose = $3 ORDER BY recorded_at DESC, seq DESC LIMIT 1",
    [tenant, contact, PURPOSE]
  );
  const row = rows[0] as { state: string; expires_at: Date | null } | undefined;
  if (row === undefined) return "UNKNOWN_NOT_CONFIGURED";
  return row.state === "granted" && (row.expires_at === null || row.expires_at.getTime() >= Date.now()) ? "ALLOWED" : "DENIED";
}
const splitCopies = async (contactIds: readonly string[]): Promise<Array<{ contact_id: string; state: string; evidence: Record<string, unknown>; actor_person_id: string | null }>> =>
  (await db.admin.query("SELECT contact_id, state, evidence, actor_person_id FROM consent_decisions WHERE contact_id = ANY($1::text[]) AND evidence->>'origin' = 'crm_merge_split' ORDER BY seq", [contactIds])).rows;

const single = (state: State): ProcessingDecisionOutcome => (state === "none" ? "UNKNOWN_NOT_CONFIGURED" : state === "granted" ? "ALLOWED" : "DENIED");
/** Fasit for en gruppe der alle beslutningene ble registrert FØR sammenslåingen (skrevet uavhengig av implementasjonen). */
const group = (states: readonly State[]): ProcessingDecisionOutcome =>
  states.some((s) => RESTRICTIVE.includes(s)) ? "DENIED" : states.every((s) => s === "granted") ? "ALLOWED" : "UNKNOWN_NOT_CONFIGURED";

async function both(members: readonly Member[], expected: ProcessingDecisionOutcome, label: string): Promise<void> {
  for (const member of members) {
    expect(await outcome(member.id), `${label}: ${member.id} (egen transaksjon)`).toBe(expected);
    expect(await inTransaction(member.id), `${label}: ${member.id} (kallerens transaksjon)`).toBe(expected);
  }
}

describe("to kontakter: hele matrisen før, under og etter en sammenslåing", () => {
  it("25 kombinasjoner: strengeste vinner, ingen får nytt samtykke, og split gir hver sin tilstand tilbake", async () => {
    for (const sourceState of STATES) {
      for (const targetState of STATES) {
        const label = `${sourceState} -> ${targetState}`;
        const source = await contactWith(sourceState);
        const target = await contactWith(targetState);
        expect(await outcome(source.id), label).toBe(single(sourceState));
        expect(await outcome(target.id), label).toBe(single(targetState));
        const mergeId = await join(source, target);
        const expected = group([sourceState, targetState]);
        await both([source, target], expected, label);
        // Ingen ALLOWED som ikke fantes hos begge før sammenslåingen.
        if (expected === "ALLOWED") expect([single(sourceState), single(targetState)], label).toEqual(["ALLOWED", "ALLOWED"]);
        const effective = await consent.getCurrentConsentState(TENANT, SP, target.id, PURPOSE);
        if (expected === "DENIED") {
          // Strengeste art først (trukket, nektet, utløpt); ved lik art den nyeste (målets beslutning er registrert sist).
          const ranked: Array<[State, Member]> = [[targetState, target], [sourceState, source]];
          const strongest = RESTRICTIVE.map((state) => ranked.find(([s]) => s === state)?.[1]).find((m) => m !== undefined);
          expect(effective?.decision_id, label).toBe(strongest?.decision);
        } else if (expected === "ALLOWED") {
          expect(effective?.decision_id, label).toBe(target.decision);
        } else {
          expect(effective, label).toBeNull();
        }
        await unjoin(mergeId, source, target);
        expect(await outcome(source.id), `${label} etter split`).toBe(single(sourceState));
        expect(await outcome(target.id), `${label} etter split`).toBe(single(targetState));
        expect((await consent.getCurrentConsentState(TENANT, SP, source.id, PURPOSE))?.decision_id ?? null, label).toBe(source.decision);
      }
    }
  }, 120_000);

  it("begrunnelsen sier at en annen kontakts beslutning gjelder", async () => {
    const source = await contactWith("withdrawn");
    const target = await contactWith("granted");
    await join(source, target);
    const result = await consent.evaluateProcessingDecision(TENANT, SP, target.id, PURPOSE);
    expect(result).toMatchObject({ outcome: "DENIED", contact_id: target.id, provenance: source.decision });
    expect(result.reason).toContain("annen kontakt i samme sammenslåtte gruppe");
    const own = await consent.evaluateProcessingDecision(TENANT, SP, source.id, PURPOSE);
    expect(own.reason).not.toContain("annen kontakt");
  });
});

describe("tre kontakter", () => {
  it("125 kombinasjoner med to sammenslåinger inn i samme mål, og delvis split", async () => {
    for (const a of STATES) {
      for (const b of STATES) {
        for (const c of STATES) {
          const label = `${a},${b},${c}`;
          const [x, y, z] = [await contactWith(a), await contactWith(b), await contactWith(c)];
          const first = await join(x, y);
          await join(z, y);
          await both([x, y, z], group([a, b, c]), label);
          await unjoin(first, x, y);
          expect(await outcome(x.id), `${label}: x alene`).toBe(single(a));
          await both([y, z], group([b, c]), `${label}: uten x`);
        }
      }
    }
  }, 240_000);

  it("en kjede (a i b i c) er én gruppe, og å dele det siste leddet gir to grupper", async () => {
    const [a, b, c] = [await contactWith("granted"), await contactWith("granted"), await contactWith("denied")];
    await join(a, b);
    const second = await join(b, c);
    await both([a, b, c], "DENIED", "kjede");
    await unjoin(second, b, c);
    await both([a, b], "ALLOWED", "a og b");
    expect(await outcome(c.id)).toBe("DENIED");
  });
});

describe("beslutninger registrert etter sammenslåingen", () => {
  it("et nytt uttrykkelig samtykke på den aktive kontakten gjelder hele gruppen, men ikke over en tilbaketrekking", async () => {
    const source = await contactWith("none");
    const target = await contactWith("none");
    await join(source, target);
    await both([source, target], "UNKNOWN_NOT_CONFIGURED", "ingen samtykke");
    const granted = await record(target.id, "granted");
    await both([source, target], "ALLOWED", "nytt samtykke på den aktive");
    expect((await consent.getCurrentConsentState(TENANT, SP, source.id, PURPOSE))?.decision_id).toBe(granted);

    const withdrawnSource = await contactWith("withdrawn");
    const active = await contactWith("none");
    await join(withdrawnSource, active);
    await record(active.id, "granted");
    await both([withdrawnSource, active], "DENIED", "tilbaketrukket kilde");
  });

  it("et samtykke registrert på den sammenslåtte (inaktive) kontakten utvides ikke til den aktive; en tredje uten samtykke fjerner det igjen", async () => {
    const source = await contactWith("none");
    const target = await contactWith("none");
    await join(source, target);
    await record(source.id, "granted");
    await both([source, target], "UNKNOWN_NOT_CONFIGURED", "samtykke på inaktiv kontakt");
    await record(target.id, "granted");
    await both([source, target], "ALLOWED", "begge har gitt");
    const third = await contactWith("none");
    await join(third, target);
    await both([source, target, third], "UNKNOWN_NOT_CONFIGURED", "ny uten samtykke");
  });

  it("en tilbaketrekking via den gamle (sammenslåtte) id-en registreres og gjelder hele gruppen", async () => {
    const source = await contactWith("granted");
    const target = await contactWith("granted");
    await join(source, target);
    await both([source, target], "ALLOWED", "begge gitt");
    await record(source.id, "withdrawn");
    await both([source, target], "DENIED", "trukket via gammel id");
  });

  it("håndheving i 'enforce' blokkerer den aktive kontakten når kilden har trukket samtykket, og hendelsen peker på beslutningen", async () => {
    await enforcement.setEnforcementMode(TENANT, SP, { purpose: PURPOSE, mode: "enforce", actor_person_id: OWNER });
    const source = await contactWith("withdrawn");
    const target = await contactWith("granted");
    await join(source, target);
    const result = await withMemoryTransaction(db.app, TENANT, [SP], (client) =>
      enforcement.enforce(client, TENANT, SP, { kind: "resolved", contact_id: target.id }, PURPOSE, "test.operation"));
    expect(result).toMatchObject({ enforcement_result: "blocked", processing_decision: { outcome: "DENIED", provenance: source.decision } });
    const events = await enforcement.listEnforcementEvents(TENANT, SP, { contact_id: target.id });
    expect(events).toEqual([expect.objectContaining({ contact_id: target.id, decision_id: source.decision, processing_outcome: "DENIED", enforcement_result: "blocked" })]);
  });
});

describe("etter split: en tilbaketrekking fra sammenslåingsperioden gjelder begge til kontakten har en egen ny beslutning", () => {
  it("trukket på den aktive under sammenslåingen (oppslag på e-post går dit): den oppdelte kontakten er fortsatt trukket til den selv samtykker", async () => {
    const source = await contactWith("granted");
    const target = await contactWith("granted");
    const mergeId = await join(source, target);
    const withdrawal = await record(target.id, "withdrawn");
    await unjoin(mergeId, source, target);
    await both([source, target], "DENIED", "etter split");
    // Restriksjonen gjelder nå som kildens EGEN, merkede beslutning (en kopi av tilbaketrekkingen), så den er kildens beslutning i begge lesinger.
    const carried = await consent.evaluateProcessingDecision(TENANT, SP, source.id, PURPOSE);
    const [copy] = await splitCopies([source.id]);
    expect(copy).toMatchObject({ contact_id: source.id, state: "withdrawn", evidence: expect.objectContaining({ from_contact_id: target.id, from_decision_id: withdrawal }) });
    expect(carried).toMatchObject({ provenance: (await consent.getCurrentConsentState(TENANT, SP, source.id, PURPOSE))!.decision_id, contact_id: source.id });
    expect(carried.provenance).not.toBe(withdrawal);
    expect(carried.reason).toContain("mens de var sammenslått");
    await record(source.id, "granted");
    expect(await outcome(source.id)).toBe("ALLOWED");
    expect(await outcome(target.id)).toBe("DENIED");
  });

  it("trukket eller nektet på den inaktive kilden under sammenslåingen: gjelder også målet etter split", async () => {
    for (const state of ["withdrawn", "denied"] as const) {
      const source = await contactWith("granted");
      const target = await contactWith("granted");
      const mergeId = await join(source, target);
      await record(source.id, state);
      await unjoin(mergeId, source, target);
      await both([source, target], "DENIED", `${state} etter split`);
    }
  });

  it("beslutninger FØR sammenslåingen eller ETTER split, en ombestemmelse under sammenslåingen og en utløpt rad følger ikke med", async () => {
    // Før sammenslåingen: kildens avslag blir hos kilden.
    const a = await contactWith("denied");
    const b = await contactWith("granted");
    await unjoin(await join(a, b), a, b);
    expect(await outcome(b.id)).toBe("ALLOWED");
    // Etter split: påvirker bare den det er registrert på.
    const c = await contactWith("granted");
    const d = await contactWith("granted");
    await unjoin(await join(c, d), c, d);
    await record(d.id, "withdrawn");
    expect(await outcome(c.id)).toBe("ALLOWED");
    // Trukket og så gitt igjen mens de var én post.
    const e = await contactWith("granted");
    const f = await contactWith("granted");
    const ef = await join(e, f);
    await record(f.id, "withdrawn");
    await record(f.id, "granted");
    await unjoin(ef, e, f);
    await both([e, f], "ALLOWED", "ombestemt");
    // Utløpt er ingen viljeserklæring: den blir bare hos den det er registrert på.
    const g = await contactWith("granted");
    const h = await contactWith("granted");
    const gh = await join(g, h);
    await record(h.id, "expired");
    await unjoin(gh, g, h);
    expect(await outcome(g.id)).toBe("ALLOWED");
    expect(await outcome(h.id)).toBe("DENIED");
  });

  it("en kjede: tilbaketrekking hos den første mens alle tre var én post gjelder også den tredje etter at den er delt ut", async () => {
    const [a, b, c] = [await contactWith("granted"), await contactWith("granted"), await contactWith("granted")];
    await join(a, b);
    const second = await join(b, c);
    await record(a.id, "withdrawn");
    await unjoin(second, b, c);
    await both([a, b], "DENIED", "a og b");
    expect(await outcome(c.id)).toBe("DENIED");
    await record(c.id, "granted");
    expect(await outcome(c.id)).toBe("ALLOWED");
  });
});

describe("avgrensning", () => {
  it("en annen tenants sammenslåinger påvirker ingenting, og rader uten sammenslåing er uendret", async () => {
    const other = "tenant-jx4b-consent-b";
    await seedTenant(db.admin, other);
    const alone = await contactWith("granted");
    const foreignSource = await contactWith("withdrawn", other);
    const foreignTarget = await contactWith("granted", other);
    await join(foreignSource, foreignTarget, other);
    // Selv en ledger-rad i en annen tenant som peker på en kontakt-id i denne påvirker ikke (tenant-filter og RLS).
    await db.admin.query(
      "INSERT INTO business_merge_ledger (merge_id, tenant_id, memory_space_id, entity_type, action, source_id, target_id, reason_code, performed_by_person_id, source) VALUES ('biz-mg-other', $1, 'business', 'contact', 'merge', $2, $3, 'manual', $4, 'test')",
      [other, foreignSource.id, alone.id, OWNER]
    );
    expect(await outcome(alone.id)).toBe("ALLOWED");
    const result = await consent.evaluateProcessingDecision(TENANT, SP, alone.id, PURPOSE);
    expect(result.reason).toBe(`siste registrerte beslutning er 'granted' (rettslig grunnlag: consent), ikke utløpt`);
    expect((await consent.getCurrentConsentState(TENANT, SP, alone.id, PURPOSE))?.decision_id).toBe(alone.decision);
  });

  it("samtykkeradene flyttes aldri av en sammenslåing eller oppdeling", async () => {
    const source = await contactWith("granted");
    const target = await contactWith("denied");
    const rows = async () => (await db.admin.query("SELECT decision_id, contact_id, state, seq FROM consent_decisions WHERE contact_id = ANY($1::text[]) ORDER BY seq", [[source.id, target.id]])).rows;
    const before = await rows();
    const mergeId = await join(source, target);
    expect(await rows()).toEqual(before);
    await unjoin(mergeId, source, target);
    expect(await rows()).toEqual(before);
  });
});

describe("oppdelingen skriver arvede restriksjoner, så eldre og ny kode er enige", () => {
  it("tilbakerulling: trukket på den ene mens de var sammenslått gir også per-rad-kode avslaget etter oppdelingen (merket, append-only, kun restriksjonen)", async () => {
    const source = await contactWith("none");
    const target = await contactWith("granted");
    const mergeId = await join(source, target);
    const withdrawal = await record(source.id, "withdrawn");
    const rowsBefore = (await db.admin.query("SELECT decision_id, state, contact_id, seq FROM consent_decisions WHERE contact_id = ANY($1::text[]) ORDER BY seq", [[source.id, target.id]])).rows;
    // Oppdelingen gjøres av en annen enn den som trakk: kopien føres på den som delte opp (det er handlingen), ikke på opphavet.
    const splitter = "person-jx4b-splitter";
    await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Annen utfører')", [splitter]);
    const split = await merge.splitMerge(TENANT, SP, { merge_id: mergeId, source_name: source.name, target_name: target.name }, { actor_person_id: splitter });
    expect(await outcome(target.id)).toBe("DENIED");
    expect(await olderCodeOutcome(target.id)).toBe("DENIED");
    expect(await olderCodeOutcome(source.id)).toBe("DENIED");
    const copies = await splitCopies([source.id, target.id]);
    expect(copies).toEqual([expect.objectContaining({ contact_id: target.id, state: "withdrawn", actor_person_id: splitter })]);
    expect(copies[0]!.evidence).toEqual({ origin: "crm_merge_split", merge_id: mergeId, split_id: split.split_id, from_contact_id: source.id, from_decision_id: withdrawal });
    expect(split.consent_restrictions).toEqual([{ decision_id: expect.stringMatching(/^cst-dec-/), contact_id: target.id, purpose: PURPOSE, state: "withdrawn" }]);
    // Ingenting eksisterende er endret, flyttet eller slettet (bare lagt til).
    const rowsAfter = (await db.admin.query("SELECT decision_id, state, contact_id, seq FROM consent_decisions WHERE contact_id = ANY($1::text[]) ORDER BY seq", [[source.id, target.id]])).rows;
    expect(rowsAfter.slice(0, rowsBefore.length)).toEqual(rowsBefore);
    expect(rowsAfter).toHaveLength(rowsBefore.length + 1);
  });

  it("bare det som mangler skrives: egen nyeste beslutning trukket/nektet gir ingen kopi, avslag gir avslagskopi, et samtykke kopieres aldri", async () => {
    const both_ = [await contactWith("granted"), await contactWith("granted")] as const;
    let mergeId = await join(both_[0], both_[1]);
    await record(both_[0].id, "withdrawn");
    await record(both_[1].id, "denied");
    await unjoin(mergeId, both_[0], both_[1]);
    expect(await splitCopies([both_[0].id, both_[1].id])).toEqual([]);

    const denied = [await contactWith("granted"), await contactWith("granted")] as const;
    mergeId = await join(denied[0], denied[1]);
    await record(denied[0].id, "denied");
    await unjoin(mergeId, denied[0], denied[1]);
    expect(await splitCopies([denied[0].id, denied[1].id])).toEqual([expect.objectContaining({ contact_id: denied[1].id, state: "denied" })]);

    const granted = [await contactWith("none"), await contactWith("none")] as const;
    mergeId = await join(granted[0], granted[1]);
    await record(granted[0].id, "granted");
    await unjoin(mergeId, granted[0], granted[1]);
    expect(await splitCopies([granted[0].id, granted[1].id])).toEqual([]);
    expect(await outcome(granted[1].id)).toBe("UNKNOWN_NOT_CONFIGURED");
  });

  it("en kontakt som fortsatt deler post med den som trakk får ingen kopi: en ombestemmelse der opphever det igjen", async () => {
    const [a, b, c] = [await contactWith("granted"), await contactWith("granted"), await contactWith("granted")];
    await join(a, b);
    const second = await join(b, c);
    await record(a.id, "withdrawn");
    await unjoin(second, b, c);
    expect(await splitCopies([a.id, b.id])).toEqual([]);
    await record(a.id, "granted");
    await both([a, b], "ALLOWED", "ombestemt mens a og b fortsatt er én post");
    expect(await outcome(c.id)).toBe("DENIED");
  });

  it("kopien tar den strengeste restriksjonen (trukket foran et nyere avslag)", async () => {
    const [s, u, w, t] = [await contactWith("granted"), await contactWith("granted"), await contactWith("granted"), await contactWith("granted")];
    const first = await join(s, t);
    await join(u, t);
    await join(w, t);
    const withdrawal = await record(u.id, "withdrawn");
    await record(w.id, "denied");
    await unjoin(first, s, t);
    expect(await splitCopies([s.id])).toEqual([expect.objectContaining({ contact_id: s.id, state: "withdrawn", evidence: expect.objectContaining({ from_contact_id: u.id, from_decision_id: withdrawal }) })]);
  });

  it("en kopi er ingen ny kilde: en kontakt som ble slått inn etterpå arver den ikke", async () => {
    const [x, y, w] = [await contactWith("granted"), await contactWith("granted"), await contactWith("granted")];
    const first = await join(x, y);
    await record(x.id, "withdrawn");
    const second = await join(w, y);
    await unjoin(first, x, y);
    expect(await splitCopies([y.id])).toHaveLength(1);
    await unjoin(second, w, y);
    expect(await splitCopies([w.id])).toEqual([]);
    expect(await outcome(w.id)).toBe("ALLOWED");
    expect(await olderCodeOutcome(w.id)).toBe("ALLOWED");
    expect(await outcome(y.id)).toBe("DENIED");
  });

  it("en oppdelingskopi overstyrer ikke et nyere, uttrykkelig valg etter en ny sammenslåing, men gjelder igjen etter en ny oppdeling", async () => {
    const [a, b] = [await contactWith("none"), await contactWith("none")];
    const first = await join(b, a);
    await record(a.id, "withdrawn");
    await unjoin(first, b, a);
    await both([a, b], "DENIED", "etter den første oppdelingen");
    const second = await join(b, a);
    await record(a.id, "granted");
    await both([a, b], "ALLOWED", "nytt uttrykkelig samtykke på den samlede posten");
    await record(a.id, "denied");
    await both([a, b], "DENIED", "et nytt avslag etterpå gjelder som før");
    await record(a.id, "granted");
    await both([a, b], "ALLOWED", "ombestemt igjen");
    await unjoin(second, b, a);
    expect(await outcome(a.id)).toBe("ALLOWED");
    expect(await outcome(b.id), "den oppdelte kontakten har fortsatt sin egen restriktive rad").toBe("DENIED");
    expect(await olderCodeOutcome(b.id)).toBe("DENIED");
    await record(b.id, "granted");
    expect(await outcome(b.id)).toBe("ALLOWED");
  });

  it("et samtykke gitt mens de var adskilt opphever ikke kopien når de slås sammen igjen", async () => {
    const [a, b] = [await contactWith("none"), await contactWith("none")];
    const first = await join(b, a);
    await record(a.id, "withdrawn");
    await unjoin(first, b, a);
    await record(a.id, "granted");
    await join(b, a);
    await both([a, b], "DENIED", "bs egen kopi gjelder til b selv, eller den samlede posten, får en ny beslutning");
  });

  it.each([{ oldGrant: true }, { oldGrant: false }])("en ny sammenslåing opphever ingen restriksjon, selv etter et samtykke i en avsluttet sammenslåing (eget gammelt samtykke: $oldGrant)", async ({ oldGrant }) => {
    const [a, b] = [await contactWith("none"), await contactWith(oldGrant ? "granted" : "none")];
    const first = await join(b, a);
    await record(a.id, "withdrawn");
    await unjoin(first, b, a);
    const second = await join(b, a);
    await record(a.id, "granted");
    await both([a, b], "ALLOWED", "nytt samtykke på den samlede posten");
    await unjoin(second, b, a);
    expect(await outcome(a.id)).toBe("ALLOWED");
    expect(await outcome(b.id)).toBe("DENIED");
    await join(b, a);
    await both([a, b], "DENIED", "tredje sammenslåing: samtykket fra den avsluttede perioden løfter ikke kopien");
    await record(a.id, "granted");
    await both([a, b], "ALLOWED", "et nytt samtykke i den nye sammenslåingen gjelder");
  });

  it("tre kontakter: å slå inn en kontakt igjen opphever ikke dens restriksjon med et samtykke fra før", async () => {
    const [a, b, c] = [await contactWith("none"), await contactWith("granted"), await contactWith("granted")];
    const first = await join(b, a);
    await record(a.id, "withdrawn");
    await unjoin(first, b, a);
    const ac = await join(a, c);
    const bc = await join(b, c);
    await record(a.id, "granted");
    await unjoin(bc, b, c);
    await unjoin(ac, a, c);
    expect(await outcome(b.id)).toBe("DENIED");
    await join(a, c);
    expect(await outcome(b.id)).toBe("DENIED");
    await join(b, c);
    await both([a, b, c], "DENIED", "b slått inn igjen");
  });

  it("kjede: et samtykke i en senere sammenslåing løfter restriksjonen bare så lenge de er ett - en kontakt uten egen ny beslutning får den tilbake ved oppdeling", async () => {
    const [h, f, r] = [await contactWith("granted"), await contactWith("granted"), await contactWith("granted")];
    const hf = await join(h, f);
    const fr = await join(f, r);
    await record(r.id, "withdrawn");
    await unjoin(fr, f, r);
    const again = await join(f, r);
    await record(r.id, "granted");
    await both([h, f, r], "ALLOWED", "nytt samtykke på den samlede posten");
    await unjoin(again, f, r);
    await both([h, f], "DENIED", "adskilt fra r igjen");
    await unjoin(hf, h, f);
    await both([h, f], "DENIED", "heller ikke h har tatt en ny beslutning selv");
    expect(await olderCodeOutcome(h.id)).toBe("DENIED");
    expect(await outcome(r.id)).toBe("ALLOWED");
    await record(h.id, "granted");
    expect(await outcome(h.id), "egen ny beslutning opphever").toBe("ALLOWED");
  });

  it("merket for oppdelingens kopier er reservert: en vanlig skriver kan ikke sette det", async () => {
    const alone = await contactWith("none");
    await expect(consent.recordConsentDecision(TENANT, SP, {
      contact_id: alone.id, purpose: PURPOSE, state: "withdrawn", legal_basis: "consent", evidence: { origin: "crm_merge_split" }, policy_version: "v1", actor_person_id: OWNER
    })).rejects.toThrow("consent_reserved_evidence_origin");
    expect(await consent.getCurrentConsentState(TENANT, SP, alone.id, PURPOSE)).toBeNull();
    // Andre opphav i evidence er vanlige skrivinger og tas imot (bare oppdelingens merke er reservert).
    await consent.recordConsentDecision(TENANT, SP, {
      contact_id: alone.id, purpose: PURPOSE, state: "withdrawn", legal_basis: "consent", evidence: { origin: "web_form" }, policy_version: "v1", actor_person_id: OWNER
    });
    expect((await consent.getCurrentConsentState(TENANT, SP, alone.id, PURPOSE))?.state).toBe("withdrawn");
  });

  it("tilfeldige rekkefølger av beslutninger, sammenslåinger og oppdelinger: uten aktiv sammenslåing leser per-rad-kode alltid det samme som ny kode", async () => {
    /** Deterministisk generator (frø gir samme forløp hver gang). */
    const mulberry = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const everyone: string[] = [];
    for (let seed = 1; seed <= 8; seed += 1) {
      const random = mulberry(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
      const members: Member[] = [];
      for (let i = 0; i < 4; i += 1) members.push(await contactWith("none"));
      everyone.push(...members.map((m) => m.id));
      let active: Array<{ id: string; source: Member; target: Member }> = [];
      const log: string[] = [];
      const previous = new Map<string, ProcessingDecisionOutcome>();
      for (let step = 0; step < 40; step += 1) {
        const roll = random();
        let justMerged = false;
        const merged = new Set(active.map((m) => m.source.id));
        const free = members.filter((m) => !merged.has(m.id));
        // En oppdeling er mulig når målet ikke er slått sammen videre (da må det leddet først).
        const splittable = active.filter((m) => !merged.has(m.target.id));
        if (roll < 0.25 && free.length > 1) {
          const source = pick(free);
          const target = pick(free.filter((m) => m.id !== source.id));
          active.push({ id: await join(source, target), source, target });
          justMerged = true;
          log.push(`merge ${source.id}>${target.id}`);
        } else if (roll < 0.5 && splittable.length > 0) {
          const chosen = pick(splittable);
          await unjoin(chosen.id, chosen.source, chosen.target);
          active = active.filter((m) => m.id !== chosen.id);
          log.push(`split ${chosen.source.id}>${chosen.target.id}`);
        } else {
          const member = pick(members);
          const state = pick(["granted", "granted", "denied", "withdrawn", "expired"] as const);
          await record(member.id, state);
          log.push(`${member.id}=${state}`);
        }
        for (const member of members) {
          const now = await outcome(member.id);
          const was = previous.get(member.id) ?? "UNKNOWN_NOT_CONFIGURED";
          const where = `frø ${seed}, ${member.id}: ${log.join("; ")}`;
          // En sammenslåing gir aldri nytt samtykke og fjerner aldri en restriksjon.
          if (justMerged && was !== "ALLOWED") expect(now, where).not.toBe("ALLOWED");
          if (justMerged && was === "DENIED") expect(now, where).toBe("DENIED");
          previous.set(member.id, now);
          if (active.some((m) => m.source.id === member.id || m.target.id === member.id)) continue;
          expect(await olderCodeOutcome(member.id), where).toBe(now);
        }
      }
    }
    expect((await splitCopies(everyone)).length, "forløpene må faktisk skrive kopier").toBeGreaterThan(3);
  }, 240_000);
});

describe("regel 2 uten skrevne kopier (ledger-rader skrevet direkte)", () => {
  const ledger = async (id: string, action: "merge" | "split", source: string, target: string, reverses: string | null = null): Promise<void> => {
    await db.admin.query(
      "INSERT INTO business_merge_ledger (merge_id, tenant_id, memory_space_id, entity_type, action, source_id, target_id, reason_code, performed_by_person_id, source, reverses_merge_id) VALUES ($1, $2, 'business', 'contact', $3, $4, $5, $6, $7, 'test', $8)",
      [id, TENANT, action, source, target, action === "split" ? "split_requested" : "manual", OWNER, reverses]
    );
  };

  it("en beslutning den ANDRE tar etter oppdelingen opphever aldri en videreført restriksjon", async () => {
    const a = await contactWith("granted");
    const b = await contactWith("granted");
    await ledger("biz-mg-c7", "merge", a.id, b.id);
    await record(a.id, "withdrawn");
    await ledger("biz-mg-c7-split", "split", a.id, b.id, "biz-mg-c7");
    expect(await outcome(b.id)).toBe("DENIED");
    await record(a.id, "granted");
    expect(await outcome(b.id)).toBe("DENIED");
    expect(await outcome(a.id)).toBe("ALLOWED");
  });
});
