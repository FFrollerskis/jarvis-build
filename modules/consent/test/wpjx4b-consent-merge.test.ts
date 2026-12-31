import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BusinessMergeService } from "@jarvis/business";
import { withMemoryTransaction } from "@jarvis/memory";
import { ConsentEnforcementService, ConsentService, type ConsentDecisionState, type ProcessingDecisionOutcome } from "../src/index.ts";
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
  merge = new BusinessMergeService(db.app);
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
    const carried = await consent.evaluateProcessingDecision(TENANT, SP, source.id, PURPOSE);
    expect(carried).toMatchObject({ provenance: withdrawal, contact_id: source.id });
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
