import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { agreementsClassCAdapters } from "@jarvis/agreements";
import { businessClassCAdapters } from "@jarvis/business";
import { commsClassCAdapters } from "@jarvis/comms";
import { growthClassCAdapters } from "@jarvis/growth";
import { operationsClassCAdapters } from "@jarvis/operations";
import { productClassCAdapters } from "@jarvis/product";
import { createHash } from "node:crypto";
import { CLASS_C_COVERAGE, classCKeyedFingerprint, classCTextFingerprint, createClassCPipeline, defaultClassCAdapters, type ClassCAdapter, type ClassCMutation, type ClassCReadFn } from "@jarvis/tool-gateway";

/**
 * WP-AUTH2b del 1: de 17 nye adapterne UTEN database og uten nettverk, mot skriptede lesinger i den formen de EKSISTERENDE lesehandlingene faktisk returnerer (formene er verifisert mot de ekte tjenestene i
 * `modules/<domene>/test/wpauth2b-*` og i `wpauth2b-class-c-flow.test.ts`). Kjører den ekte `ClassCPipeline` (preflight, readback, diff, verdikt, rollback-plan, audit-blokk) i `enforce`. Dekker kantene e2e-testene
 * ikke naturlig treffer: feilformede svar (fail-lukket), «ikke funnet rett etter skriving», delvis effekt, tidsavbrudd og de rene valideringsreglene. Ingen fritekst (tittel, grunn, melding) skal noen gang være i beviset.
 */
type Resp = { data: JsonValue; external_id?: string } | Error;
type Script = Record<string, Resp[]>;

const ALL: ClassCAdapter[] = [
  ...defaultClassCAdapters(), ...growthClassCAdapters(), ...businessClassCAdapters(), ...operationsClassCAdapters(), ...productClassCAdapters(), ...agreementsClassCAdapters(), ...commsClassCAdapters()
];
const adapterOf = (key: string): ClassCAdapter => {
  const found = ALL.find((a) => a.key === key);
  if (found === undefined) throw new Error(`ingen adapter ${key}`);
  return found;
};

/** Sekvensielle svar per handling (siste svar gjentas, så en readback-retry får samme svar). En `Error` kastes. */
function reader(script: Script): { read: ClassCReadFn; calls: Array<{ action: string; parameters: Record<string, JsonValue> }> } {
  const used: Record<string, number> = {};
  const calls: Array<{ action: string; parameters: Record<string, JsonValue> }> = [];
  const read: ClassCReadFn = async (action, parameters) => {
    calls.push({ action, parameters });
    const list = script[action] ?? [];
    const index = used[action] ?? 0;
    used[action] = index + 1;
    const response = list[Math.min(index, list.length - 1)];
    if (response === undefined) throw new Error(`unscripted:${action}`);
    if (response instanceof Error) throw response;
    return response;
  };
  return { read, calls };
}

interface Outcome { block: string | null; reason: string | null; audit: Record<string, any>; calls: Array<{ action: string; parameters: Record<string, JsonValue> }> } // eslint-disable-line @typescript-eslint/no-explicit-any

async function exec(key: string, params: Record<string, JsonValue>, script: Script, mutation: ClassCMutation, mode: "enforce" | "observe" = "enforce"): Promise<Outcome> {
  const adapter = adapterOf(key);
  const [toolId, action] = key.split(".") as [string, string];
  const run = createClassCPipeline({ mode, adapters: [adapter], readbackRetryDelayMs: 1 }).begin({ tool_id: toolId, action, capability_class: "C" }, { isRegistered: () => true });
  if (run === null) throw new Error("ingen kjøring");
  const { read, calls } = reader(script);
  const pre = await run.preflight(params, read, { replay: false });
  if (pre.block !== null) return { block: pre.block, reason: null, audit: run.auditBlock() as Record<string, any>, calls }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const post = await run.verify(params, mutation, read);
  return { block: null, reason: post.postconditionReason, audit: run.auditBlock() as Record<string, any>, calls }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const T = "tenant-x";
const NOTHING: ClassCMutation = { external_id: null, data: null };
const AT = "2026-01-01T00:00:00.000Z";
const SECRETISH = "FRITEKST-som-aldri-skal-i-bevis";
const fp = (text: string) => classCTextFingerprint(text);
/** F-7: filnavn står som NØKLET avtrykk (kun 12 hex, ingen lengde); verdien er tilfeldig per prosess, så testene sjekker formen og sammenligner innen én kjøring. */
const KEYED = { hmac_12: expect.stringMatching(/^[0-9a-f]{12}$/) };
/** Det USALTEDE avtrykket (SHA-256, første 12 hex) en angriper kan regne ut for enhver kandidat: skal ALDRI stå i bevis for personopplysninger (B-F2). */
const unsaltedSha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);

const lead = (over: Record<string, JsonValue> = {}): Resp => ({ data: { lead_id: "lead-1", status: "new", closed_at: null, has_close_reason: false, title_sha256_12: "0123456789ab", ...over } });
const opp = (over: Record<string, JsonValue> = {}): Resp => ({ data: { opportunity_id: "opp-1", stage: "new", closed_at: null, has_close_reason: false, value_ore: null, title_sha256_12: "0123456789ab", ...over } });
const gone: Resp = { data: null };
const notFound = new Error("lead_not_found (404)");
const timeout = new Error("tool_timeout");

describe("alle nye adaptere: struktur", () => {
  it("de 17 nøklene er nøyaktig de som ble flyttet fra sibling_of_covered, og ingen har eierens kontrollhandling", () => {
    const keys = ALL.map((a) => a.key);
    for (const key of [
      "business.close_lead", "business.close_opportunity", "business.defer_open_loop", "business.delete_lead", "business.delete_opportunity", "business.resolve_open_loop", "business.update_opportunity_stage",
      "comms.contacts_create", "comms.contacts_update", "comms.edit_message", "contract.set_status", "drive.create_folder", "growth.conclude_experiment", "growth.set_experiment_status",
      "operations.escalate_task", "operations.set_status", "product.set_status"
    ]) expect(keys, key).toContain(key);
    expect(new Set(keys).size, "duplikate nøkler").toBe(keys.length);
    expect(keys.filter((k) => /revoke|freeze|pause|owner_controls|kill/.test(k)), "eierens stopp-/kontrollhandlinger kan aldri få adapter").toEqual([]);
  });
});

describe("business.close_lead / close_opportunity", () => {
  const P = { tenant_id: T, lead_id: "lead-1", outcome: "converted" };

  it("validate: hver avvikende parameter har sin kode; gyldig er null", () => {
    const v = (over: Record<string, JsonValue>) => adapterOf("business.close_lead").validate({ ...P, ...over });
    expect(v({})).toBeNull();
    expect(v({ tenant_id: "" })).toBe("tenant_id_missing");
    expect(v({ lead_id: " " })).toBe("lead_id_missing");
    expect(v({ outcome: "won" })).toBe("outcome_unknown");
    expect(v({ reason: "" })).toBe("reason_invalid");
    expect(v({ reason: "x".repeat(501) })).toBe("reason_invalid");
    const o = (over: Record<string, JsonValue>) => adapterOf("business.close_opportunity").validate({ tenant_id: T, opportunity_id: "opp-1", outcome: "won", ...over });
    expect(o({})).toBeNull();
    expect(o({ outcome: "converted" })).toBe("outcome_unknown");
    expect(o({ final_value_ore: -1 })).toBe("final_value_ore_invalid");
    expect(o({ final_value_ore: 1.5 })).toBe("final_value_ore_invalid");
    expect(o({ final_value_ore: 0 })).toBeNull();
  });

  it("lead lukket uten grunn: bekreftet (status, lukket, grunn uendret=false), rollback = tilbake til forrige status, readback uten fritekst", async () => {
    const r = await exec("business.close_lead", P, { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT })] }, NOTHING);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified", violations: [] } });
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", complete: true, steps: [{ tool_id: "business", action: "update_lead_status", parameters: { tenant_id: T, lead_id: "lead-1", status: "new" } }] });
    expect(r.calls.map((c) => c.action)).toEqual(["inspect_lead", "inspect_lead"]);
    expect(r.calls[0]!.parameters).toEqual({ tenant_id: T, lead_id: "lead-1" });
  });

  it("lead lukket med grunn: grunnen er kun et FLAGG i bevis (aldri teksten); uten flagg etter handlingen er det et brudd", async () => {
    const withReason = { ...P, reason: SECRETISH };
    const ok = await exec("business.close_lead", withReason, { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT, has_close_reason: true })] }, NOTHING);
    expect(ok.audit["verdict"]).toBe("verified");
    expect(JSON.stringify(ok.audit)).not.toContain(SECRETISH);
    const missing = await exec("business.close_lead", withReason, { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT, has_close_reason: false })] }, NOTHING);
    expect(missing).toMatchObject({ reason: "postcondition_mismatch", audit: { verdict: "mismatch" } });
  });

  it("delvis effekt: status endret men lukketidspunkt ikke satt (eller omvendt) er mismatch, og uendret rad etter «vellykket» kall er mismatch", async () => {
    expect((await exec("business.close_lead", P, { inspect_lead: [lead(), lead({ status: "converted", closed_at: null })] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.close_lead", P, { inspect_lead: [lead(), lead({ status: "new", closed_at: AT })] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.close_lead", P, { inspect_lead: [lead(), lead()] }, NOTHING)).reason).toBe("postcondition_mismatch");
  });

  it("preflight: lead som ikke finnes og ukjent nåstatus blokkerer FØR noe skrives; allerede lukket med samme utfall er kun en advarsel", async () => {
    expect((await exec("business.close_lead", P, { inspect_lead: [gone] }, NOTHING)).block).toBe("class_c_preflight_invalid:lead_not_found");
    expect((await exec("business.close_lead", P, { inspect_lead: [lead({ status: "legacy" })] }, NOTHING)).block).toBe("class_c_preflight_invalid:unknown_current_status");
    const again = await exec("business.close_lead", P, { inspect_lead: [lead({ status: "converted", closed_at: AT }), lead({ status: "converted", closed_at: AT })] }, NOTHING);
    expect(again.audit["preflight"]).toMatchObject({ warnings: ["already_closed_with_outcome"] });
    expect(again.audit["rollback"]).toMatchObject({ kind: "none" });
  });

  it("lesefeil: readback som kaster (tidsavbrudd/ikke funnet) og feil i før-lesingen gir unverified/blokkert, aldri en stille suksess", async () => {
    expect((await exec("business.close_lead", P, { inspect_lead: [lead(), timeout] }, NOTHING)).reason).toBe("postcondition_unverified:readback_failed");
    expect((await exec("business.close_lead", P, { inspect_lead: [lead(), notFound] }, NOTHING)).reason).toBe("postcondition_unverified:target_missing");
    expect((await exec("business.close_lead", P, { inspect_lead: [timeout] }, NOTHING)).block).toBe("class_c_preflight_failed:entity:timeout");
    expect((await exec("business.close_lead", P, { inspect_lead: [lead(), gone] }, NOTHING)).reason).toBe("postcondition_unverified:predicate_error"); // raden er borte etter lukking: adapterfeil = unverified
  });

  it("opportunity: utfall, lukkegrunn og endelig verdi (øre) følger tjenestens regel; rollback gjenoppretter verdien når den var satt", async () => {
    const Q = { tenant_id: T, opportunity_id: "opp-1", outcome: "won", final_value_ore: 250000 };
    const ok = await exec("business.close_opportunity", Q, { inspect_opportunity: [opp({ stage: "negotiation", value_ore: 100000 }), opp({ stage: "won", closed_at: AT, value_ore: 250000 })] }, NOTHING);
    expect(ok.audit["verdict"]).toBe("verified");
    expect(ok.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ action: "update_opportunity_stage", parameters: { tenant_id: T, opportunity_id: "opp-1", stage: "negotiation", value_ore: 100000 } }] });
    const wrongValue = await exec("business.close_opportunity", Q, { inspect_opportunity: [opp({ stage: "negotiation", value_ore: 100000 }), opp({ stage: "won", closed_at: AT, value_ore: 100000 })] }, NOTHING);
    expect(wrongValue.reason).toBe("postcondition_mismatch");
    // uten ny verdi skal verdien ikke røres
    const noValue = await exec("business.close_opportunity", { tenant_id: T, opportunity_id: "opp-1", outcome: "lost" }, { inspect_opportunity: [opp({ stage: "proposal", value_ore: 5 }), opp({ stage: "lost", closed_at: AT, value_ore: 9 })] }, NOTHING);
    expect(noValue.reason).toBe("postcondition_mismatch");
  });

  it("opportunity: verdien kommer som tall eller siffer-streng fra transporten (bigint) og sammenlignes likt", async () => {
    const Q = { tenant_id: T, opportunity_id: "opp-1", outcome: "won", final_value_ore: 250000 };
    const r = await exec("business.close_opportunity", Q, { inspect_opportunity: [opp({ stage: "proposal", value_ore: "100000" }), opp({ stage: "won", closed_at: AT, value_ore: "250000" })] }, NOTHING);
    expect(r.audit["verdict"]).toBe("verified");
  });

  it("F-2: hadde muligheten ingen verdi og kallet satte en, har rollback et trinn 2 som fjerner den (`update_opportunity` med `value_ore: null`); planen er ferdig, og notatet påstår ikke lenger at en nullstilling ikke finnes", async () => {
    const Q = { tenant_id: T, opportunity_id: "opp-1", outcome: "won", final_value_ore: 250000 };
    const r = await exec("business.close_opportunity", Q, { inspect_opportunity: [opp({ stage: "negotiation", value_ore: null }), opp({ stage: "won", closed_at: AT, value_ore: 250000 })] }, NOTHING);
    expect(r.audit["verdict"]).toBe("verified");
    const rollback = r.audit["rollback"] as { kind: string; complete: boolean; registered: boolean[]; steps: unknown[]; note: string };
    expect(rollback).toMatchObject({ kind: "compensating_action", complete: true, registered: [true, true] });
    expect(rollback.steps).toEqual([
      { tool_id: "business", action: "update_opportunity_stage", parameters: { tenant_id: T, opportunity_id: "opp-1", stage: "negotiation" } },
      { tool_id: "business", action: "update_opportunity", parameters: { tenant_id: T, opportunity_id: "opp-1", value_ore: null } }
    ]);
    expect(rollback.note).toContain("Trinn 2");
    expect(rollback.note).not.toMatch(/finnes ikke/);
    // plassen følger med også i trinn 2 (A-M3)
    const inSpace = await exec("business.close_opportunity", { ...Q, memory_space: "personal" }, { inspect_opportunity: [opp({ stage: "negotiation", value_ore: null }), opp({ stage: "won", closed_at: AT, value_ore: 250000 })] }, NOTHING);
    for (const step of (inSpace.audit["rollback"] as { steps: Array<{ parameters: Record<string, JsonValue> }> }).steps) expect(step.parameters).toMatchObject({ tenant_id: T, memory_space: "personal" });
  });

  it("F-2: trinn 2 kommer BARE når kallet satte en verdi på en mulighet uten verdi: uten `final_value_ore`, med lik verdi, med en tidligere verdi (gjenopprettes i trinn 1) og for lead er planen ett trinn", async () => {
    const stepsOf = async (params: Record<string, JsonValue>, before: Resp, after: Resp, key = "business.close_opportunity"): Promise<Array<{ action: string; parameters: Record<string, JsonValue> }>> =>
      ((await exec(key, params, { inspect_opportunity: [before, after] }, NOTHING)).audit["rollback"] as { steps: Array<{ action: string; parameters: Record<string, JsonValue> }> }).steps;
    const base = { tenant_id: T, opportunity_id: "opp-1", outcome: "won" };
    expect(await stepsOf(base, opp({ stage: "proposal", value_ore: null }), opp({ stage: "won", closed_at: AT, value_ore: null })), "uten ny verdi").toHaveLength(1);
    expect(await stepsOf({ ...base, final_value_ore: 5 }, opp({ stage: "proposal", value_ore: 5 }), opp({ stage: "won", closed_at: AT, value_ore: 5 })), "lik verdi").toHaveLength(1);
    const restored = await stepsOf({ ...base, final_value_ore: 5 }, opp({ stage: "proposal", value_ore: 9 }), opp({ stage: "won", closed_at: AT, value_ore: 5 }));
    expect(restored.map((s) => s.action), "tidligere verdi gjenopprettes i trinn 1").toEqual(["update_opportunity_stage"]);
    expect(restored[0]!.parameters).toMatchObject({ stage: "proposal", value_ore: 9 });
    // den nullbare verdien er 0 (ikke «ingen verdi»): å sette 0 på en mulighet uten verdi er også et satt felt som må fjernes
    expect(await stepsOf({ ...base, final_value_ore: 0 }, opp({ stage: "proposal", value_ore: null }), opp({ stage: "won", closed_at: AT, value_ore: 0 })), "final_value_ore 0 på en mulighet uten verdi").toHaveLength(2);
    const closedLead = await exec("business.close_lead", { tenant_id: T, lead_id: "lead-1", outcome: "converted" }, { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT })] }, NOTHING);
    expect((closedLead.audit["rollback"] as { steps: unknown[] }).steps).toHaveLength(1);
  });
});

describe("business.update_opportunity_stage", () => {
  const P = { tenant_id: T, opportunity_id: "opp-1", stage: "proposal" };

  it("validate: ukjent stadium og ugyldig verdi avvises før noe reserveres", () => {
    const a = adapterOf("business.update_opportunity_stage");
    expect(a.validate(P)).toBeNull();
    expect(a.validate({ ...P, stage: "closed" })).toBe("stage_unknown");
    expect(a.validate({ ...P, value_ore: -5 })).toBe("value_ore_invalid");
    expect(a.validate({ ...P, opportunity_id: "" })).toBe("opportunity_id_missing");
  });

  it("åpent stadium: closed=false og grunn uendret; til terminal: closed=true; ut av terminal: lukkegrunnen nullstilles", async () => {
    expect((await exec("business.update_opportunity_stage", P, { inspect_opportunity: [opp(), opp({ stage: "proposal" })] }, NOTHING)).audit["verdict"]).toBe("verified");
    expect((await exec("business.update_opportunity_stage", { ...P, stage: "won" }, { inspect_opportunity: [opp({ stage: "negotiation" }), opp({ stage: "won", closed_at: AT })] }, NOTHING)).audit["verdict"]).toBe("verified");
    const reopen = await exec("business.update_opportunity_stage", { ...P, stage: "negotiation" }, { inspect_opportunity: [opp({ stage: "lost", closed_at: AT, has_close_reason: true }), opp({ stage: "negotiation", closed_at: null, has_close_reason: false })] }, NOTHING);
    expect(reopen.audit["verdict"]).toBe("verified");
    // lukkegrunnen ble IKKE nullstilt ved gjenåpning: tjenestens regel er brutt
    const stale = await exec("business.update_opportunity_stage", { ...P, stage: "negotiation" }, { inspect_opportunity: [opp({ stage: "lost", closed_at: AT, has_close_reason: true }), opp({ stage: "negotiation", closed_at: null, has_close_reason: true })] }, NOTHING);
    expect(stale.reason).toBe("postcondition_mismatch");
  });

  it("rollback: forrige stadium (og verdi) via samme handling; none når stadium og verdi var like; manuell når forrige stadium er ukjent", async () => {
    const r = await exec("business.update_opportunity_stage", { ...P, value_ore: 900 }, { inspect_opportunity: [opp({ value_ore: 100 }), opp({ stage: "proposal", value_ore: 900 })] }, NOTHING);
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ parameters: { stage: "new", value_ore: 100 } }] });
    const same = await exec("business.update_opportunity_stage", P, { inspect_opportunity: [opp({ stage: "proposal" }), opp({ stage: "proposal" })] }, NOTHING);
    expect(same.audit["rollback"]).toMatchObject({ kind: "none" });
    expect(same.audit["preflight"]).toMatchObject({ warnings: ["stage_unchanged"] });
  });

  it("F-2: en verdi satt på en mulighet uten verdi gir rollback et trinn 2 (`update_opportunity` med `value_ore: null`) siden stadie-handlingen selv ikke kan nullstille; uten ny verdi er planen ett trinn", async () => {
    const r = await exec("business.update_opportunity_stage", { ...P, value_ore: 900 }, { inspect_opportunity: [opp({ value_ore: null }), opp({ stage: "proposal", value_ore: 900 })] }, NOTHING);
    const rollback = r.audit["rollback"] as { kind: string; complete: boolean; registered: boolean[]; steps: unknown[]; note: string };
    expect(rollback).toMatchObject({ kind: "compensating_action", complete: true, registered: [true, true] });
    expect(rollback.steps).toEqual([
      { tool_id: "business", action: "update_opportunity_stage", parameters: { tenant_id: T, opportunity_id: "opp-1", stage: "new" } },
      { tool_id: "business", action: "update_opportunity", parameters: { tenant_id: T, opportunity_id: "opp-1", value_ore: null } }
    ]);
    expect(rollback.note).not.toMatch(/kan ikke nullstilles/);
    const noValue = await exec("business.update_opportunity_stage", P, { inspect_opportunity: [opp({ value_ore: null }), opp({ stage: "proposal", value_ore: null })] }, NOTHING);
    expect((noValue.audit["rollback"] as { steps: unknown[] }).steps).toHaveLength(1);
    const restored = await exec("business.update_opportunity_stage", { ...P, value_ore: 900 }, { inspect_opportunity: [opp({ value_ore: 100 }), opp({ stage: "proposal", value_ore: 900 })] }, NOTHING);
    expect((restored.audit["rollback"] as { steps: unknown[] }).steps, "tidligere verdi gjenopprettes i trinn 1").toHaveLength(1);
  });
});

describe("business.delete_lead / delete_opportunity: «borte» uten endring av adapter-grensesnittet", () => {
  const P = { tenant_id: T, lead_id: "lead-1" };
  /** Endrings-id i den lengden tjenesten faktisk lager (`biz-chg-<uuid>`, 44 tegn; F-5: en kort id som `chg-1` skjulte at notatet var for langt). */
  const CHANGE_ID = "biz-chg-3f2b8c1e-5d4a-4e6b-9a7c-1b2d3e4f5a6b";
  const ACK: ClassCMutation = { external_id: "lead-1", data: { deleted: true, entity_id: "lead-1", change_id: CHANGE_ID } };

  it("data:null fra inspect (raden finnes ikke) + tjenestens bekreftelse = verifisert; før-snapshotet har radens tilstand, etter-snapshotet har roten null", async () => {
    const r = await exec("business.delete_lead", P, { inspect_lead: [lead(), gone] }, ACK);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified", violations: [] } });
    expect(r.audit["before"]).toMatchObject({ state: { lead: { status: "new", closed: false } } });
    expect(r.audit["after"]).toMatchObject({ state: { lead: null, delete_acknowledged: true } });
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual", steps: [], complete: true });
    expect(CHANGE_ID).toHaveLength(44);
    expect(r.audit["rollback"].note).toContain(CHANGE_ID);
    expect(r.audit["rollback"].note.startsWith("Slettingen er permanent: gjenopprett manuelt"), "anvisningen står først").toBe(true);
  });

  it("raden finnes fortsatt (slettingen virket ikke), eller mangler bekreftelsen, eller bekrefter feil id: mismatch", async () => {
    expect((await exec("business.delete_lead", P, { inspect_lead: [lead(), lead()] }, ACK)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.delete_lead", P, { inspect_lead: [lead(), gone] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.delete_lead", P, { inspect_lead: [lead(), gone] }, { external_id: "x", data: { deleted: true, entity_id: "lead-ANNEN" } })).reason).toBe("postcondition_mismatch");
    expect((await exec("business.delete_lead", P, { inspect_lead: [lead(), gone] }, { external_id: "x", data: { deleted: false, entity_id: "lead-1" } })).reason).toBe("postcondition_mismatch");
  });

  it("en FEILET eller uforståelig readback er aldri «borte»: tidsavbrudd = unverified, og et svar som verken er null eller et objekt = unverified (ikke en falsk suksess)", async () => {
    expect((await exec("business.delete_lead", P, { inspect_lead: [lead(), timeout] }, ACK)).reason).toBe("postcondition_unverified:readback_failed");
    expect((await exec("business.delete_lead", P, { inspect_lead: [lead(), { data: "feil-form" }] }, ACK)).reason).toBe("postcondition_unverified:predicate_error");
    expect((await exec("business.delete_lead", P, { inspect_lead: [lead(), { data: [] }] }, ACK)).reason).toBe("postcondition_unverified:predicate_error");
  });

  it("preflight: raden finnes ikke (ingen sletting av noe som ikke er der) og feilet lesing blokkerer; observe blokkerer aldri men noterer would_block", async () => {
    expect((await exec("business.delete_lead", P, { inspect_lead: [gone] }, ACK)).block).toBe("class_c_preflight_invalid:lead_not_found");
    expect((await exec("business.delete_lead", P, { inspect_lead: [timeout] }, ACK)).block).toBe("class_c_preflight_failed:entity:timeout");
    const observed = await exec("business.delete_lead", P, { inspect_lead: [gone, gone] }, ACK, "observe");
    expect(observed.block).toBeNull();
    expect(observed.audit["would_block"]).toEqual(["preflight:preflight_invalid:lead_not_found"]);
  });

  it("opportunity-søsken: samme regler, egen lesehandling og egen nøkkel", async () => {
    const Q = { tenant_id: T, opportunity_id: "opp-1" };
    const ok = await exec("business.delete_opportunity", Q, { inspect_opportunity: [opp({ stage: "won", closed_at: AT, value_ore: 5 }), gone] }, { external_id: "opp-1", data: { deleted: true, entity_id: "opp-1" } });
    expect(ok.audit["verdict"]).toBe("verified");
    expect(ok.calls.map((c) => c.action)).toEqual(["inspect_opportunity", "inspect_opportunity"]);
    expect((await exec("business.delete_opportunity", Q, { inspect_opportunity: [opp(), opp()] }, { external_id: "opp-1", data: { deleted: true, entity_id: "opp-1" } })).reason).toBe("postcondition_mismatch");
  });

  it("validate: tenant og id kreves", () => {
    expect(adapterOf("business.delete_lead").validate({ lead_id: "l" })).toBe("tenant_id_missing");
    expect(adapterOf("business.delete_lead").validate({ tenant_id: T })).toBe("lead_id_missing");
    expect(adapterOf("business.delete_opportunity").validate({ tenant_id: T, opportunity_id: "" })).toBe("opportunity_id_missing");
  });
});

describe("business.resolve_open_loop / defer_open_loop", () => {
  const loop = (over: Record<string, JsonValue> = {}): Resp => ({ data: { open_loop_id: "loop-1", loop_type: "stalled_opportunity", status: "open", due_at: null, resolution_outcome: null, resolution_reason: null, ...over } });
  const RES = { tenant_id: T, open_loop_id: "loop-1", resolution_reason: SECRETISH, outcome: "acted" };
  const DEF = { tenant_id: T, open_loop_id: "loop-1", due_at: "2030-05-01T10:00:00Z" };
  /** Tjenestens kvittering (F-1): `UPDATE ... RETURNING *` svarer med raden; transporten gir `external_id` og `data` (raden). */
  const LOOP_ACK: ClassCMutation = { external_id: "loop-1", data: { open_loop_id: "loop-1", status: "resolved" } };

  it("validate: begrunnelse kreves for resolve, kjent utfall, og due_at kreves for defer", () => {
    const resolve = adapterOf("business.resolve_open_loop");
    expect(resolve.validate(RES)).toBeNull();
    expect(resolve.validate({ ...RES, resolution_reason: "" })).toBe("resolution_reason_missing");
    expect(resolve.validate({ ...RES, outcome: "ignored" })).toBe("outcome_unknown");
    expect(resolve.validate({ tenant_id: T, open_loop_id: "l", resolution_reason: "r" })).toBeNull();
    expect(adapterOf("business.defer_open_loop").validate({ tenant_id: T, open_loop_id: "l" })).toBe("due_at_missing");
  });

  it("resolve: løst med oppgitt utfall og grunn-flagg, fristen uendret; teksten er aldri i bevis; rollback manuell", async () => {
    const r = await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: SECRETISH, resolved_at: AT })] }, LOOP_ACK);
    expect(r.audit["verdict"]).toBe("verified");
    expect(JSON.stringify(r.audit)).not.toContain(SECRETISH);
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual" });
    expect((await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "dismissed", resolution_reason: "x" })] }, LOOP_ACK)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop()] }, LOOP_ACK)).reason).toBe("postcondition_mismatch");
  });

  it("resolve: en ikke-åpen løkke blokkeres (tjenesten ville gitt et stille null), og en løkke som ikke finnes likeså", async () => {
    expect((await exec("business.resolve_open_loop", RES, { read_open_loop: [loop({ status: "resolved" })] }, NOTHING)).block).toBe("class_c_preflight_invalid:open_loop_not_open");
    expect((await exec("business.resolve_open_loop", RES, { read_open_loop: [gone] }, NOTHING)).block).toBe("class_c_preflight_invalid:open_loop_not_found");
    expect((await exec("business.defer_open_loop", DEF, { read_open_loop: [loop({ status: "resolved" })] }, NOTHING)).block).toBe("class_c_preflight_invalid:open_loop_not_open");
  });

  it("finansavledet løkke (merket uten felt): preflight slipper gjennom (ingen kunstig sperre), men etterkontrollen er unverified `unobservable`, aldri verified og aldri en lekkasje", async () => {
    const withheld: Resp = { data: { finance_withheld: true, note_no: "Holdt tilbake" } };
    const r = await exec("business.resolve_open_loop", RES, { read_open_loop: [withheld, withheld] }, NOTHING);
    expect(r).toMatchObject({ block: null, reason: "postcondition_unverified:class_c_unobservable", audit: { verdict: "unverified" } });
    expect(r.audit["preflight"]).toMatchObject({ outcome: "passed", warnings: ["finance_withheld_unobservable"] });
    expect(JSON.stringify(r.audit)).not.toContain("Holdt tilbake");
    expect((await exec("business.defer_open_loop", DEF, { read_open_loop: [withheld, withheld] }, NOTHING)).reason).toBe("postcondition_unverified:class_c_unobservable");
  });

  it("defer: fristen er det oppgitte ØYEBLIKKET (sammenlignet som UTC, uansett skrivemåte), status uendret; rollback = forrige frist", async () => {
    const r = await exec("business.defer_open_loop", { ...DEF, due_at: "2030-05-01T12:00:00+02:00" }, { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: new Date("2030-05-01T10:00:00Z").toISOString() })] }, LOOP_ACK);
    expect(r.audit["verdict"]).toBe("verified");
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ action: "defer_open_loop", parameters: { tenant_id: T, open_loop_id: "loop-1", due_at: "2030-01-01T00:00:00.000Z" } }] });
    expect((await exec("business.defer_open_loop", DEF, { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: "2030-06-01T00:00:00.000Z" })] }, LOOP_ACK)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.defer_open_loop", DEF, { read_open_loop: [loop(), loop({ due_at: "2030-05-01T10:00:00.000Z", status: "resolved" })] }, LOOP_ACK)).reason).toBe("postcondition_mismatch");
  });

  it("defer uten tidssone (A-L6): eksakt øyeblikk kan ikke påstås, så fristen er `unobservable` (unverified, coverage.complete=false) i stedet for en vakuøs bekreftelse; kallet blokkeres ikke (advarsel); uten tidligere frist er rollback manuell", async () => {
    const r = await exec("business.defer_open_loop", { ...DEF, due_at: "2030-05-01" }, { read_open_loop: [loop(), loop({ due_at: "2030-05-01T00:00:00.000Z" })] }, LOOP_ACK);
    expect(r.audit["preflight"]).toMatchObject({ outcome: "passed", warnings: ["due_at_without_timezone_not_exact"] });
    expect(r).toMatchObject({ block: null, reason: "postcondition_unverified:class_c_unobservable", audit: { verdict: "unverified" } });
    expect(r.audit["violations"]).toEqual([{ path: "due_at", rule: "unobservable", expected: "due_at_without_exact_instant" }]);
    expect(r.audit["coverage"]).toMatchObject({ complete: false });
    expect(r.audit["coverage"].unobservable).toContain("due_at");
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual" });
    // en løkke som allerede HAR en frist og ikke ble flyttet bestod før (`present`): nå er det ikke lenger `verified`
    const unmoved = await exec("business.defer_open_loop", { ...DEF, due_at: "2030-05-01" }, { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: "2030-01-01T00:00:00.000Z" })] }, LOOP_ACK);
    expect(unmoved).toMatchObject({ reason: "postcondition_unverified:class_c_unobservable", audit: { verdict: "unverified" } });
    // klokkeslett uten tidssone er heller ikke et eksakt øyeblikk
    expect((await exec("business.defer_open_loop", { ...DEF, due_at: "2030-05-01T10:00:00" }, { read_open_loop: [loop(), loop({ due_at: "2030-05-01T10:00:00.000Z" })] }, LOOP_ACK)).audit["verdict"]).toBe("unverified");
    // med tidssone (Z, +02:00, -0500) er øyeblikket eksakt og bevist
    for (const due_at of ["2030-05-01T10:00:00Z", "2030-05-01T12:00:00+02:00", "2030-05-01T05:00:00-0500"]) {
      const exact = await exec("business.defer_open_loop", { ...DEF, due_at }, { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: "2030-05-01T10:00:00.000Z" })] }, LOOP_ACK);
      expect(exact.audit["verdict"], due_at).toBe("verified");
      expect(exact.audit["coverage"], due_at).toMatchObject({ complete: true });
    }
  });

  it("B-I1: en blank-men-ikke-tom grunn er gyldig også her (verktøyskjemaet og transporten krever kun en ikke-tom streng), så adapteren er ikke strengere i enforce enn verktøyet er med flagget AV; tom streng og ikke-streng avvises", async () => {
    const resolve = adapterOf("business.resolve_open_loop");
    expect(resolve.validate({ ...RES, resolution_reason: "   " })).toBeNull();
    expect(resolve.validate({ ...RES, resolution_reason: "\n" })).toBeNull();
    expect(resolve.validate({ ...RES, resolution_reason: "" })).toBe("resolution_reason_missing");
    expect(resolve.validate({ ...RES, resolution_reason: 5 })).toBe("resolution_reason_missing");
    expect(resolve.validate({ ...RES, resolution_reason: null })).toBe("resolution_reason_missing");
    const r = await exec("business.resolve_open_loop", { ...RES, resolution_reason: "   " }, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "   " })] }, LOOP_ACK);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(r.audit["after"].state.has_resolution_reason).toBe(true);
    // flagget er presist: en tom streng (eller manglende grunn) i etter-lesingen er IKKE en lagret grunn
    const emptyAfter = await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "" })] }, LOOP_ACK);
    expect(emptyAfter.reason).toBe("postcondition_mismatch");
    expect(emptyAfter.audit["after"].state.has_resolution_reason).toBe(false);
  });

  it("F-1: tjenestens kvittering kreves - `UPDATE ... WHERE status = 'open'` gir `data: null` når en annen aktør alt har løst løkken (tapt kappløp) og etterlesingen likevel viser riktig sluttilstand: da er verdiktet `mismatch`, aldri `verified` (resolve)", async () => {
    // før = open, tjenesten svarte null (ingenting skrevet), etter = resolved med SAMME utfall (den andre aktørens skriving): uten kvitteringskravet var dette `verified`
    const lost = await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "den andre aktørens grunn" })] }, NOTHING);
    expect(lost).toMatchObject({ block: null, reason: "postcondition_mismatch", audit: { verdict: "mismatch" } });
    expect(lost.audit["violations"]).toEqual([{ path: "service_acknowledged", rule: "expected_equals", expected: true, actual: false }]);
    expect(lost.audit["after"].state.service_acknowledged).toBe(false);
    // med tjenestens kvittering for samme løkke er samme etterlesing bekreftet, og kvitteringen er et flagg (aldri raden) i beviset
    const acked = await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "min grunn" })] }, { external_id: "loop-1", data: { open_loop_id: "loop-1", resolution_reason: SECRETISH } });
    expect(acked).toMatchObject({ reason: null, audit: { verdict: "verified", violations: [] } });
    expect(acked.audit["after"].state.service_acknowledged).toBe(true);
    expect(JSON.stringify(acked.audit)).not.toContain(SECRETISH);
  });

  it("F-1: samme kvitteringskrav for defer (tapt kappløp gir `mismatch`), og en kvittering for en ANNEN løkke eller et objekt uten løkke-id er ingen kvittering", async () => {
    const script = { read_open_loop: [loop(), loop({ due_at: "2030-05-01T10:00:00.000Z" })] };
    const lost = await exec("business.defer_open_loop", DEF, script, NOTHING);
    expect(lost).toMatchObject({ block: null, reason: "postcondition_mismatch", audit: { verdict: "mismatch" } });
    expect(lost.audit["violations"]).toEqual([{ path: "service_acknowledged", rule: "expected_equals", expected: true, actual: false }]);
    for (const [label, mutation] of [
      ["en annen løkke", { external_id: "loop-ANNEN", data: { open_loop_id: "loop-ANNEN" } }],
      ["objekt uten løkke-id", { external_id: "loop-1", data: { status: "open" } }],
      ["id som ikke er en streng", { external_id: "loop-1", data: { open_loop_id: 1 } }],
      ["liste i stedet for rad", { external_id: "loop-1", data: [] }],
      ["streng i stedet for rad", { external_id: "loop-1", data: "loop-1" }],
      ["bare external_id uten rad", { external_id: "loop-1", data: null }]
    ] as Array<[string, ClassCMutation]>) {
      expect((await exec("business.defer_open_loop", DEF, script, mutation)).reason, `defer: ${label}`).toBe("postcondition_mismatch");
      expect((await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "x" })] }, mutation)).reason, `resolve: ${label}`).toBe("postcondition_mismatch");
    }
    expect((await exec("business.defer_open_loop", DEF, script, LOOP_ACK)).audit["verdict"]).toBe("verified");
  });

  it("F-1: kvitteringen er et rent flagg også direkte mot etter-snapshotet: uten løkke-id i parameterne finnes ingen kvittering, selv om svaret heller ikke har noen id (undefined er ikke lik undefined)", () => {
    const reads = { loop: { ok: true as const, data: (loop() as { data: JsonValue }).data, external_id: null } };
    for (const key of ["business.resolve_open_loop", "business.defer_open_loop"]) {
      const snapshot = (params: Record<string, JsonValue>, mutation: ClassCMutation) => adapterOf(key).after.snapshot(params, mutation, reads, { state: {}, context: {} }).state["service_acknowledged"];
      expect(snapshot({ tenant_id: T }, { external_id: null, data: {} }), `${key}: ingen id på noen av sidene`).toBe(false);
      expect(snapshot({ tenant_id: T, open_loop_id: "loop-1" }, LOOP_ACK), `${key}: samme id`).toBe(true);
      expect(snapshot({ tenant_id: T, open_loop_id: "loop-1" }, NOTHING), `${key}: ingen rad`).toBe(false);
    }
  });

  it("F-1: i `observe` endrer et tapt kappløp aldri utfallet (kun revisjonsraden sier `mismatch`), og en finansavledet løkke er `unverified` uansett kvittering (kvitteringen sjekkes ikke når ingenting kan observeres)", async () => {
    const lost = await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "x" })] }, NOTHING, "observe");
    expect(lost).toMatchObject({ block: null, reason: null, audit: { verdict: "mismatch" } });
    const withheld: Resp = { data: { finance_withheld: true, note_no: "Holdt tilbake" } };
    for (const mutation of [NOTHING, LOOP_ACK]) {
      const r = await exec("business.resolve_open_loop", RES, { read_open_loop: [withheld, withheld] }, mutation);
      expect(r, "finansavledet").toMatchObject({ reason: "postcondition_unverified:class_c_unobservable", audit: { verdict: "unverified" } });
      expect(r.audit["after"].state).toEqual({ observable: false });
    }
  });
});

describe("tilstandsmaskin-adaptere: operations.set_status, product.set_status, contract.set_status (felles fabrikk)", () => {
  const task = (over: Record<string, JsonValue> = {}): Resp => ({ data: { task_id: "task-1", status: "open", closed_at: null, title: SECRETISH, ...over } });
  const item = (over: Record<string, JsonValue> = {}): Resp => ({ data: { item_id: "item-1", status: "new", closed_at: null, title: SECRETISH, ...over } });
  const contract = (over: Record<string, JsonValue> = {}): Resp => ({ data: { contract_id: "contract-1", status: "draft", title: SECRETISH, ...over } });

  it("validate: tenant, id og kjent målstatus (statuslisten kommer fra domenets egen tilstandsmaskin)", () => {
    expect(adapterOf("operations.set_status").validate({ tenant_id: T, task_id: "t", status: "in_progress" })).toBeNull();
    expect(adapterOf("operations.set_status").validate({ tenant_id: T, task_id: "t", status: "triaged" })).toBe("status_unknown");
    expect(adapterOf("product.set_status").validate({ tenant_id: T, item_id: "i", status: "triaged" })).toBeNull();
    expect(adapterOf("product.set_status").validate({ tenant_id: T, item_id: "", status: "triaged" })).toBe("item_id_missing");
    expect(adapterOf("contract.set_status").validate({ tenant_id: T, contract_id: "c", status: "review" })).toBeNull();
    expect(adapterOf("contract.set_status").validate({ contract_id: "c", status: "review" })).toBe("tenant_id_missing");
    expect(adapterOf("contract.set_status").validate({ tenant_id: T, contract_id: "c", status: "done" })).toBe("status_unknown");
  });

  it("operations: lovlig overgang bekreftes, lukking setter closed (Date eller streng), gjenåpning nullstiller; fritekst er aldri i bevis", async () => {
    const P = { tenant_id: T, task_id: "task-1", status: "in_progress" };
    const ok = await exec("operations.set_status", P, { get_task: [task(), task({ status: "in_progress" })] }, NOTHING);
    expect(ok.audit["verdict"]).toBe("verified");
    expect(JSON.stringify(ok.audit)).not.toContain(SECRETISH);
    expect(ok.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ tool_id: "operations", action: "set_status", parameters: { tenant_id: T, task_id: "task-1", status: "open" } }] });
    const done = await exec("operations.set_status", { ...P, status: "done" }, { get_task: [task({ status: "in_progress" }), task({ status: "done", closed_at: AT })] }, NOTHING);
    expect(done.audit["verdict"]).toBe("verified");
    const asDate = (iso: string) => new Date(iso) as unknown as JsonValue; // Postgres gir `Date`-objekter, en JSON-transport gir strenger: begge betyr «lukketidspunkt satt»
    const doneDate = await exec("operations.set_status", { ...P, status: "done" }, { get_task: [task({ status: "in_progress" }), task({ status: "done", closed_at: asDate(AT) })] }, NOTHING);
    expect(doneDate.audit["verdict"]).toBe("verified");
    expect((await exec("operations.set_status", { ...P, status: "done" }, { get_task: [task({ status: "in_progress" }), task({ status: "done", closed_at: asDate("ikke-en-dato") })] }, NOTHING)).reason).toBe("postcondition_mismatch"); // en ugyldig dato er ikke et lukketidspunkt
    const noClose = await exec("operations.set_status", { ...P, status: "done" }, { get_task: [task({ status: "in_progress" }), task({ status: "done", closed_at: null })] }, NOTHING);
    expect(noClose.reason).toBe("postcondition_mismatch");
    const reopen = await exec("operations.set_status", { ...P, status: "open" }, { get_task: [task({ status: "done", closed_at: AT }), task({ status: "open", closed_at: null })] }, NOTHING);
    expect(reopen.audit["verdict"]).toBe("verified");
  });

  it("operations: ulovlig overgang og ukjent nåstatus blokkeres FØR skriving (med tilstandsmaskinens egen regel); uendret status er en no-op med advarsel og closed uendret", async () => {
    const P = { tenant_id: T, task_id: "task-1", status: "blocked" };
    expect((await exec("operations.set_status", P, { get_task: [task({ status: "done", closed_at: AT })] }, NOTHING)).block).toBe("class_c_preflight_invalid:invalid_transition:done_to_blocked");
    expect((await exec("operations.set_status", P, { get_task: [task({ status: "legacy" })] }, NOTHING)).block).toBe("class_c_preflight_invalid:unknown_current_status");
    expect((await exec("operations.set_status", P, { get_task: [gone] }, NOTHING)).block).toBe("class_c_preflight_invalid:task_not_found");
    const noop = await exec("operations.set_status", { ...P, status: "open" }, { get_task: [task(), task()] }, NOTHING);
    expect(noop.audit["verdict"]).toBe("verified");
    expect(noop.audit["preflight"]).toMatchObject({ warnings: ["status_unchanged"] });
    expect(noop.audit["rollback"]).toMatchObject({ kind: "none" });
  });

  it("operations: statusen endret men lukketidspunktet gjorde ikke det (eller omvendt) er mismatch; ulesbar etter-rad er unverified", async () => {
    const P = { tenant_id: T, task_id: "task-1", status: "cancelled" };
    expect((await exec("operations.set_status", P, { get_task: [task(), task({ status: "cancelled", closed_at: null })] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("operations.set_status", P, { get_task: [task(), task({ status: "open", closed_at: AT })] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("operations.set_status", P, { get_task: [task(), timeout] }, NOTHING)).reason).toBe("postcondition_unverified:readback_failed");
    expect((await exec("operations.set_status", P, { get_task: [task(), gone] }, NOTHING)).reason).toBe("postcondition_unverified:predicate_error");
  });

  it("rollback: manuell når overgangen tilbake ikke er lovlig (fra done kan bare open nås), med de lovlige overgangene i notatet", async () => {
    const r = await exec("operations.set_status", { tenant_id: T, task_id: "task-1", status: "done" }, { get_task: [task({ status: "blocked" }), task({ status: "done", closed_at: AT })] }, NOTHING).catch((e: unknown) => e);
    // blocked -> done er ikke lovlig: blokkeres i preflight
    expect(r).toMatchObject({ block: "class_c_preflight_invalid:invalid_transition:blocked_to_done" });
    const ok = await exec("operations.set_status", { tenant_id: T, task_id: "task-1", status: "done", actor_person_id: "person-a" }, { get_task: [task({ status: "in_progress" }), task({ status: "done", closed_at: AT })] }, NOTHING);
    expect(ok.audit["rollback"]).toMatchObject({ kind: "manual" }); // done -> in_progress er ikke lovlig, kun open
    expect(ok.audit["rollback"].note).toContain("open");
    const back = await exec("operations.set_status", { tenant_id: T, task_id: "task-1", status: "blocked", actor_person_id: "person-a" }, { get_task: [task({ status: "in_progress" }), task({ status: "blocked" })] }, NOTHING);
    expect(back.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ parameters: { status: "in_progress", actor_person_id: "person-a" } }] });
  });

  it("product: closed følger shipped/declined/closed; gjenåpning (til new) nullstiller; uendret status lar closed stå", async () => {
    const P = { tenant_id: T, item_id: "item-1", status: "shipped" };
    expect((await exec("product.set_status", P, { get_item: [item({ status: "in_progress" }), item({ status: "shipped", closed_at: AT })] }, NOTHING)).audit["verdict"]).toBe("verified");
    expect((await exec("product.set_status", P, { get_item: [item({ status: "in_progress" }), item({ status: "shipped", closed_at: null })] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("product.set_status", { ...P, status: "new" }, { get_item: [item({ status: "declined", closed_at: AT }), item({ status: "new", closed_at: null })] }, NOTHING)).audit["verdict"]).toBe("verified");
    expect((await exec("product.set_status", P, { get_item: [item({ status: "new" })] }, NOTHING)).block).toBe("class_c_preflight_invalid:invalid_transition:new_to_shipped");
    expect((await exec("product.set_status", { ...P, status: "closed" }, { get_item: [item({ status: "closed", closed_at: AT }), item({ status: "closed", closed_at: AT })] }, NOTHING)).audit["verdict"]).toBe("verified");
  });

  it("contract: kun status (ingen lukketidsstempel); ulovlig juridisk overgang blokkeres FØR skriving og aldri avgjort av en modell", async () => {
    const P = { tenant_id: T, contract_id: "contract-1", status: "review" };
    const ok = await exec("contract.set_status", P, { get_contract: [contract(), contract({ status: "review" })] }, NOTHING);
    expect(ok.audit["verdict"]).toBe("verified");
    expect(ok.audit["before"]).toMatchObject({ state: { status: "draft" } });
    expect(Object.keys(ok.audit["before"].state)).toEqual(["status"]);
    expect(ok.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ tool_id: "contract", action: "set_status", parameters: { tenant_id: T, contract_id: "contract-1", status: "draft" } }] });
    expect((await exec("contract.set_status", { ...P, status: "active" }, { get_contract: [contract()] }, NOTHING)).block).toBe("class_c_preflight_invalid:invalid_transition:draft_to_active");
    expect((await exec("contract.set_status", P, { get_contract: [contract(), contract()] }, NOTHING)).reason).toBe("postcondition_mismatch");
    // tjenesten har ingen no-op-vern: draft -> draft er lovlig og skriver, statusen er den samme
    expect((await exec("contract.set_status", { ...P, status: "draft" }, { get_contract: [contract(), contract()] }, NOTHING)).audit["verdict"]).toBe("verified");
  });

  it("observe endrer aldri utfallet, men registrerer would_block og verdikt", async () => {
    const r = await exec("operations.set_status", { tenant_id: T, task_id: "task-1", status: "done" }, { get_task: [task({ status: "blocked" }), task({ status: "blocked" })] }, NOTHING, "observe");
    expect(r.block).toBeNull();
    expect(r.reason).toBeNull();
    expect(r.audit["mode"]).toBe("observe");
    expect(r.audit["would_block"]).toEqual(expect.arrayContaining(["preflight:preflight_invalid:invalid_transition:blocked_to_done"]));
  });
});

describe("operations.escalate_task", () => {
  const esc = (over: Record<string, JsonValue> = {}): Resp => ({ data: { task_id: "task-1", status: "open", escalation_level: 0, escalated_at: null, escalated_to_person_id: null, title: SECRETISH, ...over } });
  const P = { tenant_id: T, task_id: "task-1" };

  it("validate: mottaker må være en ikke-tom streng når oppgitt", () => {
    const a = adapterOf("operations.escalate_task");
    expect(a.validate(P)).toBeNull();
    expect(a.validate({ ...P, escalated_to_person_id: "person-b" })).toBeNull();
    expect(a.validate({ ...P, escalated_to_person_id: "" })).toBe("escalated_to_person_id_invalid");
    expect(a.validate({ tenant_id: T })).toBe("task_id_missing");
  });

  it("nivået økes med NØYAKTIG én og tidspunkt settes; uttrykkelig mottaker må stemme, ellers er mottakeren tolerert; rollback er manuell", async () => {
    const ok = await exec("operations.escalate_task", P, { get_task: [esc({ escalation_level: 1, escalated_at: AT }), esc({ escalation_level: 2, escalated_at: AT, escalated_to_person_id: "vendor-kontakt" })] }, NOTHING);
    expect(ok.audit["verdict"]).toBe("verified");
    expect(ok.audit["rollback"]).toMatchObject({ kind: "manual", steps: [] });
    expect(JSON.stringify(ok.audit)).not.toContain(SECRETISH);
    expect((await exec("operations.escalate_task", P, { get_task: [esc(), esc({ escalation_level: 2, escalated_at: AT })] }, NOTHING)).reason).toBe("postcondition_mismatch"); // økte med to
    expect((await exec("operations.escalate_task", P, { get_task: [esc(), esc()] }, NOTHING)).reason).toBe("postcondition_mismatch"); // ingenting skjedde
    expect((await exec("operations.escalate_task", P, { get_task: [esc(), esc({ escalation_level: 1, escalated_at: null })] }, NOTHING)).reason).toBe("postcondition_mismatch"); // uten tidspunkt
    const explicit = { ...P, escalated_to_person_id: "person-b" };
    expect((await exec("operations.escalate_task", explicit, { get_task: [esc(), esc({ escalation_level: 1, escalated_at: AT, escalated_to_person_id: "person-b" })] }, NOTHING)).audit["verdict"]).toBe("verified");
    expect((await exec("operations.escalate_task", explicit, { get_task: [esc(), esc({ escalation_level: 1, escalated_at: AT, escalated_to_person_id: "person-c" })] }, NOTHING)).reason).toBe("postcondition_mismatch");
  });

  it("preflight: oppgaven finnes; ukjent nivå (ikke et tall) kan ikke økes: blokkeres FØR skriving i enforce, og i observe gir den unverified (aldri en falsk bekreftelse)", async () => {
    expect((await exec("operations.escalate_task", P, { get_task: [gone] }, NOTHING)).block).toBe("class_c_preflight_invalid:task_not_found");
    const unknownLevel = { get_task: [esc({ escalation_level: "x" }), esc({ escalation_level: 1, escalated_at: AT })] };
    expect((await exec("operations.escalate_task", P, unknownLevel, NOTHING)).block).toBe("class_c_preflight_invalid:unknown_escalation_level");
    const odd = await exec("operations.escalate_task", P, unknownLevel, NOTHING, "observe");
    expect(odd.block).toBeNull();
    expect(odd.audit["would_block"]).toEqual(["preflight:preflight_invalid:unknown_escalation_level", "verify:postcondition_unverified:class_c_unobservable"]);
    expect(odd.audit["verdict"]).toBe("unverified");
  });
});

describe("growth.set_experiment_status / conclude_experiment", () => {
  const exp = (over: Record<string, JsonValue> = {}): Resp => ({ data: { experiment_id: "exp-1", status: "draft", result_summary: null, started_at: null, ended_at: null, name: SECRETISH, hypothesis: SECRETISH, ...over } });
  const P = { tenant_id: T, experiment_id: "exp-1", status: "running" };

  it("validate: tenant, id og kjent status (fra eksperimentets tilstandsmaskin)", () => {
    const a = adapterOf("growth.set_experiment_status");
    expect(a.validate(P)).toBeNull();
    expect(a.validate({ ...P, status: "Running" })).toBe("status_unknown");
    expect(a.validate({ ...P, tenant_id: "" })).toBe("tenant_id_missing");
    expect(a.validate({ ...P, experiment_id: "" })).toBe("experiment_id_missing");
  });

  it("set_experiment_status: lovlig overgang bekreftes og rollback er forrige status; ulovlig blokkeres; resultatoppsummering er kun et flagg", async () => {
    const ok = await exec("growth.set_experiment_status", P, { get_experiment: [exp(), exp({ status: "running", started_at: AT })] }, NOTHING);
    expect(ok.audit["verdict"]).toBe("verified");
    // draft -> running kan IKKE angres via tilstandsmaskinen (running når kun concluded/abandoned): rollback er en manuell prosedyre med de lovlige overgangene
    expect(ok.audit["rollback"]).toMatchObject({ kind: "manual", steps: [] });
    expect(ok.audit["rollback"].note).toContain("concluded, abandoned");
    expect(JSON.stringify(ok.audit)).not.toContain(SECRETISH);
    // draft -> abandoned KAN angres (abandoned -> draft er lovlig): en kompenserende handling som er klar til bruk
    const abandon = await exec("growth.set_experiment_status", { ...P, status: "abandoned", actor_person_id: "person-a" }, { get_experiment: [exp(), exp({ status: "abandoned", ended_at: AT })] }, NOTHING);
    expect(abandon.audit["verdict"]).toBe("verified");
    expect(abandon.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ tool_id: "growth", action: "set_experiment_status", parameters: { tenant_id: T, experiment_id: "exp-1", status: "draft", actor_person_id: "person-a" } }] });
    expect((await exec("growth.set_experiment_status", { ...P, status: "concluded" }, { get_experiment: [exp()] }, NOTHING)).block).toMatch(/^class_c_preflight_invalid:invalid_transition:draft_to_/);
    expect((await exec("growth.set_experiment_status", P, { get_experiment: [exp(), exp()] }, NOTHING)).reason).toBe("postcondition_mismatch");
    const withSummary = await exec("growth.set_experiment_status", { ...P, result_summary: SECRETISH }, { get_experiment: [exp(), exp({ status: "running", result_summary: SECRETISH })] }, NOTHING);
    expect(withSummary.audit["verdict"]).toBe("verified");
    expect(JSON.stringify(withSummary.audit)).not.toContain(SECRETISH);
    expect((await exec("growth.set_experiment_status", { ...P, result_summary: SECRETISH }, { get_experiment: [exp(), exp({ status: "running", result_summary: null })] }, NOTHING)).reason).toBe("postcondition_mismatch");
  });

  it("set_experiment_status (A-L5/RJ08): en lest status utenfor tilstandsmaskinen (ukjent streng, feil case, tom streng, null, tall) blokkeres som `unknown_current_status` FØR noe skrives; overgangen vurderes aldri mot en ukjent fra-status", async () => {
    for (const status of ["bogus", "RUNNING", "", null, 5, true]) {
      const r = await exec("growth.set_experiment_status", P, { get_experiment: [exp({ status })] }, NOTHING);
      expect(r.block, String(status)).toBe("class_c_preflight_invalid:unknown_current_status");
      expect(r.calls.map((c) => c.action), String(status)).toEqual(["get_experiment"]); // kun den ene lesingen; ingen etterlesing, siden skrivingen aldri skjedde
    }
    // observe: utfallet endres aldri av blokkeringen, men årsaken står i `would_block`
    const observed = await exec("growth.set_experiment_status", P, { get_experiment: [exp({ status: "bogus" }), exp({ status: "running" })] }, NOTHING, "observe");
    expect(observed.block).toBeNull();
    expect(observed.audit["would_block"]).toEqual(expect.arrayContaining(["preflight:preflight_invalid:unknown_current_status"]));
    // et eksperiment uten statusfelt i det hele tatt er likeså ukjent
    const bare: Resp = { data: { experiment_id: "exp-1" } };
    expect((await exec("growth.set_experiment_status", P, { get_experiment: [bare] }, NOTHING)).block).toBe("class_c_preflight_invalid:unknown_current_status");
  });

  const report = (status: string, outcomes: JsonValue[] = [], variants: JsonValue[] = [{ variant_id: "var-1" }, { variant_id: "var-2" }], plan: JsonValue = { primary_metric: "ctr", metric_direction: "higher" }): Resp => ({
    data: { experiment: { experiment_id: "exp-1", status, hypothesis: SECRETISH }, plan, variants, evaluation: null, evaluation_digest: "d", recent_outcomes: outcomes }
  });
  const C = { experiment_id: "exp-1", decided_by: "owner", verdict: "winner", winner_variant_id: "var-1", rationale: SECRETISH };
  const outcome = (over: Record<string, JsonValue> = {}): JsonValue => ({ outcome_id: "out-1", verdict: "winner", winner_variant_id: "var-1", decided_by: "owner", rationale: SECRETISH, ...over });
  const M: ClassCMutation = { external_id: "out-1", data: { outcome: { outcome_id: "out-1", verdict: "winner" }, replayed: false, experiment_status: "concluded" } };

  it("conclude: validate (decided_by, dom, vinner)", () => {
    const a = adapterOf("growth.conclude_experiment");
    expect(a.validate(C)).toBeNull();
    expect(a.validate({ ...C, decided_by: "model" })).toBe("decided_by_unknown");
    expect(a.validate({ ...C, verdict: "maybe" })).toBe("verdict_unknown");
    expect(a.validate({ ...C, winner_variant_id: "" })).toBe("winner_variant_id_invalid");
    expect(a.validate({ ...C, experiment_id: "" })).toBe("experiment_id_missing");
  });

  it("conclude: utfallsraden (id fra mutasjonen) finnes med riktig dom og vinner, og eksperimentet er avsluttet; fritekst er aldri i bevis; rollback manuell", async () => {
    const ok = await exec("growth.conclude_experiment", C, { get_experiment_report: [report("running"), report("concluded", [outcome()])] }, M);
    expect(ok).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(JSON.stringify(ok.audit)).not.toContain(SECRETISH);
    expect(ok.audit["rollback"]).toMatchObject({ kind: "manual" });
    expect(ok.calls[0]!.parameters).toEqual({ experiment_id: "exp-1" });
  });

  it("conclude: manglende utfallsrad, feil dom/vinner, og eksperiment som ikke ble avsluttet er brudd; ulesbar rapport er unverified", async () => {
    const run = (after: Resp) => exec("growth.conclude_experiment", C, { get_experiment_report: [report("running"), after] }, M);
    expect((await run(report("concluded", []))).reason).toBe("postcondition_mismatch");
    expect((await run(report("concluded", [outcome({ verdict: "no_winner" })]))).reason).toBe("postcondition_mismatch");
    expect((await run(report("concluded", [outcome({ winner_variant_id: "var-2" })]))).reason).toBe("postcondition_mismatch");
    expect((await run(report("running", [outcome()]))).reason).toBe("postcondition_mismatch");
    expect((await run(report("concluded", [outcome({ outcome_id: "out-ANNEN" })]))).reason).toBe("postcondition_mismatch");
    expect((await exec("growth.conclude_experiment", C, { get_experiment_report: [report("running"), timeout] }, M)).reason).toBe("postcondition_unverified:readback_failed");
    expect((await exec("growth.conclude_experiment", C, { get_experiment_report: [report("running"), { data: { x: 1 } }] }, M)).reason).toBe("postcondition_unverified:predicate_error");
  });

  it("conclude preflight: eksperimentet finnes og er åpent, og en valgt vinner må være en variant i eksperimentet (blokkeres FØR utfallet registreres)", async () => {
    expect((await exec("growth.conclude_experiment", C, { get_experiment_report: [gone] }, M)).block).toBe("class_c_preflight_invalid:experiment_not_found");
    expect((await exec("growth.conclude_experiment", C, { get_experiment_report: [report("concluded")] }, M)).block).toBe("class_c_preflight_invalid:experiment_closed:concluded");
    expect((await exec("growth.conclude_experiment", C, { get_experiment_report: [report("abandoned")] }, M)).block).toBe("class_c_preflight_invalid:experiment_closed:abandoned");
    expect((await exec("growth.conclude_experiment", { ...C, winner_variant_id: "var-9" }, { get_experiment_report: [report("running")] }, M)).block).toBe("class_c_preflight_invalid:winner_not_in_experiment");
    // uten plan feiler registeret alltid (`experiment_plan_missing`, også for `abandoned`): blokkeres før reservasjon
    const noPlan = report("running", [], [{ variant_id: "var-1" }, { variant_id: "var-2" }], null);
    expect((await exec("growth.conclude_experiment", C, { get_experiment_report: [noPlan] }, M)).block).toBe("class_c_preflight_invalid:experiment_plan_missing");
    expect((await exec("growth.conclude_experiment", { experiment_id: "exp-1", decided_by: "owner", verdict: "abandoned" }, { get_experiment_report: [noPlan] }, M)).block).toBe("class_c_preflight_invalid:experiment_plan_missing");
    // en rapport uten lesbar status (ikke en streng) er ukjent: blokkeres, aldri antatt åpen (A-L5)
    for (const status of [null, 5, true]) {
      const unreadable: Resp = { data: { experiment: { experiment_id: "exp-1", status }, plan: { primary_metric: "ctr" }, variants: [{ variant_id: "var-1" }], evaluation: null, evaluation_digest: "d", recent_outcomes: [] } };
      expect((await exec("growth.conclude_experiment", C, { get_experiment_report: [unreadable] }, M)).block, String(status)).toBe("class_c_preflight_invalid:unknown_current_status");
    }
  });

  it("conclude: dommene gir riktig sluttstatus (abandoned→abandoned, inconclusive→uendret, regelavgjort uten dom→tjenestens egen status) og regelavgjort vinner er tolerert", async () => {
    const abandoned = await exec("growth.conclude_experiment", { experiment_id: "exp-1", decided_by: "owner", verdict: "abandoned" }, { get_experiment_report: [report("running"), report("abandoned", [outcome({ verdict: "abandoned", winner_variant_id: null })])] }, { external_id: "out-1", data: { experiment_status: "abandoned" } });
    expect(abandoned.audit["verdict"]).toBe("verified");
    const inconclusive = await exec("growth.conclude_experiment", { experiment_id: "exp-1", decided_by: "owner", verdict: "inconclusive" }, { get_experiment_report: [report("running"), report("running", [outcome({ verdict: "inconclusive", winner_variant_id: null })])] }, { external_id: "out-1", data: { experiment_status: "running" } });
    expect(inconclusive.audit["verdict"]).toBe("verified");
    const byRule = await exec("growth.conclude_experiment", { experiment_id: "exp-1", decided_by: "rule" }, { get_experiment_report: [report("running"), report("concluded", [outcome({ decided_by: "rule", verdict: "winner", winner_variant_id: "var-2" })])] }, { external_id: "out-1", data: { outcome: { verdict: "winner" }, experiment_status: "concluded" } });
    expect(byRule.audit["verdict"]).toBe("verified");
  });

  /** Tjenestens kvittering i regelmodus: utfallsraden den skrev (`recordOutcome` gir `outcome`, `replayed` og `experiment_status`). */
  const receipt = (verdict: string, winner: string | null, status = "concluded"): ClassCMutation => ({ external_id: "out-1", data: { outcome: { outcome_id: "out-1", verdict, winner_variant_id: winner }, replayed: false, experiment_status: status } });
  const RULE = { experiment_id: "exp-1", decided_by: "rule" };

  it("F-3 flyt A: i regelmodus ignorerer tjenesten en oppgitt vinner, så en id som ikke er en variant blokkerer IKKE (tidligere falsk `winner_not_in_experiment`); eiermodus blokkerer fortsatt", async () => {
    const run = (params: Record<string, JsonValue>) => exec("growth.conclude_experiment", params, { get_experiment_report: [report("running"), report("concluded", [outcome({ decided_by: "rule", verdict: "winner", winner_variant_id: "var-1" })])] }, receipt("winner", "var-1"));
    const rule = await run({ ...RULE, winner_variant_id: "var-9" });
    expect(rule).toMatchObject({ block: null, reason: null, audit: { verdict: "verified", violations: [] } });
    expect(rule.audit["after"]).toMatchObject({ state: { outcome_winner: "var-1" } });
    expect((await run({ ...RULE, verdict: "winner", winner_variant_id: "var-9" })).audit["verdict"], "rule med oppgitt dom").toBe("verified");
    expect((await run({ ...RULE, decided_by: "owner", verdict: "winner", winner_variant_id: "var-9" })).block, "owner").toBe("class_c_preflight_invalid:winner_not_in_experiment");
  });

  it("F-3 flyt B: i regelmodus er forventet vinner tjenestens egen (kvitteringen), ikke den oppgitte: en oppgitt vinner som avviker fra evalueringen gir `verified`, ikke `mismatch`; kvitteringen og utfallsraden må likevel stemme", async () => {
    const rows = (winner: string | null, verdict = winner === null ? "no_winner" : "winner") => ({ get_experiment_report: [report("running"), report("concluded", [outcome({ decided_by: "rule", verdict, winner_variant_id: winner })])] });
    // evalueringen kårer var-1 (eller ingen) mens kallet oppga var-2: tjenesten lagrer evalueringens
    expect((await exec("growth.conclude_experiment", { ...RULE, winner_variant_id: "var-2" }, rows("var-1"), receipt("winner", "var-1"))).audit["verdict"]).toBe("verified");
    expect((await exec("growth.conclude_experiment", { ...RULE, winner_variant_id: "var-2" }, rows(null), receipt("no_winner", null))).audit["verdict"]).toBe("verified");
    // uten oppgitt vinner er forventningen den samme (tidligere kun tolerert): raden må ha kvitteringens vinner
    expect((await exec("growth.conclude_experiment", RULE, rows("var-1"), receipt("winner", "var-1"))).audit["verdict"]).toBe("verified");
    const wrongRow = await exec("growth.conclude_experiment", { ...RULE, winner_variant_id: "var-2" }, rows("var-2"), receipt("winner", "var-1"));
    expect(wrongRow).toMatchObject({ reason: "postcondition_mismatch", audit: { verdict: "mismatch" } });
    expect(wrongRow.audit["violations"]).toEqual([{ path: "outcome_winner", rule: "expected_equals", expected: "var-1", actual: "var-2" }]);
    const winnerFromNowhere = await exec("growth.conclude_experiment", RULE, rows("var-2", "no_winner"), receipt("no_winner", null));
    expect(winnerFromNowhere.audit["violations"]).toEqual([{ path: "outcome_winner", rule: "expected_equals", expected: null, actual: "var-2" }]);
    // kvitteringen har ikke vinnerfeltet (eldre form): vinneren er tolerert som før, og dommen følger fortsatt kvitteringen
    expect((await exec("growth.conclude_experiment", RULE, rows("var-2"), { external_id: "out-1", data: { outcome: { verdict: "winner" }, experiment_status: "concluded" } })).audit["verdict"]).toBe("verified");
    // eiermodus er uendret: den oppgitte vinneren ER forventningen
    expect((await exec("growth.conclude_experiment", { ...C, winner_variant_id: "var-2" }, rows("var-1"), M)).reason).toBe("postcondition_mismatch");
  });

  it("F-3: `winner_variant_id` valideres bare i eiermodus (regelmodus ignorerer den): blank/tom id er ugyldig for owner men ikke for rule", () => {
    const a = adapterOf("growth.conclude_experiment");
    expect(a.validate({ ...RULE, winner_variant_id: "" })).toBeNull();
    expect(a.validate({ ...RULE, winner_variant_id: "   " })).toBeNull();
    expect(a.validate({ ...C, winner_variant_id: "   " })).toBe("winner_variant_id_invalid");
    expect(a.validate({ ...C, winner_variant_id: "" })).toBe("winner_variant_id_invalid");
  });
});

describe("drive.create_folder (søsken til drive.create_file)", () => {
  const FOLDER = (over: Record<string, JsonValue> = {}): Resp => ({ data: { id: "folder-9", name: "Prosjektmappe", mimeType: "application/vnd.google-apps.folder", trashed: false, parents: ["p1"], headRevisionId: null, modifiedTime: AT, ...over } });
  const P = { name: "Prosjektmappe", parent_folder_id: "p1" };
  const M: ClassCMutation = { external_id: "folder-9", data: null };
  const parent = (): Resp => ({ data: { id: "p1", name: "Rot", mimeType: "application/vnd.google-apps.folder", trashed: false, parents: [], headRevisionId: null, modifiedTime: AT } });

  it("mappen finnes med riktig id, navn (avtrykk), forelder og mappetype; rollback = drive.trash (registrert verktøy)", async () => {
    const r = await exec("drive.create_folder", P, { get_metadata: [parent(), FOLDER()] }, M);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ tool_id: "drive", action: "trash", parameters: { file_id: "folder-9" } }] });
    expect(r.audit["after"]).toMatchObject({ state: { file: { name: KEYED } } });
    expect(r.audit["coverage"]).toMatchObject({ complete: true, unobservable: [] }); // en mappe har intet innhold å erklære uobserverbart (til forskjell fra create_file)
    expect(r.audit["coverage"].checked).toEqual(expect.arrayContaining(["file.id", "file.name", "file.trashed", "file.parents", "file.mime_type"]));
    expect(JSON.stringify(r.audit)).not.toContain("Prosjektmappe");
  });

  it("en FIL (ikke en mappe), feil navn, papirkurv og feil forelder er brudd; og create_file krever IKKE mappetypen (adapteren er uendret)", async () => {
    expect((await exec("drive.create_folder", P, { get_metadata: [parent(), FOLDER({ mimeType: "text/plain" })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("drive.create_folder", P, { get_metadata: [parent(), FOLDER({ name: "Annet" })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("drive.create_folder", P, { get_metadata: [parent(), FOLDER({ trashed: true })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("drive.create_folder", P, { get_metadata: [parent(), FOLDER({ parents: ["annen"] })] }, M)).reason).toBe("postcondition_mismatch");
    const asFile = await exec("drive.create_file", { name: "Prosjektmappe", content: "x", parent_folder_id: "p1" }, { get_metadata: [parent(), FOLDER({ mimeType: "text/plain" })] }, M);
    expect(asFile.audit["verdict"]).toBe("verified");
  });

  it("uten forelder: ingen før-lesing; en mappe som ikke finnes rett etter skriving er unverified (forsinket lesing), aldri mismatch", async () => {
    const r = await exec("drive.create_folder", { name: "Prosjektmappe" }, { get_metadata: [FOLDER()] }, M);
    expect(r.calls.map((c) => c.action)).toEqual(["get_metadata"]);
    expect(r.audit["verdict"]).toBe("verified");
    expect((await exec("drive.create_folder", { name: "Prosjektmappe" }, { get_metadata: [new Error("not found (404)")] }, M)).reason).toBe("postcondition_unverified:target_missing");
    expect((await exec("drive.create_folder", P, { get_metadata: [new Error("not found (404)")] }, M)).block).toBe("class_c_target_not_found:parent");
  });
});

describe("comms.contacts_create / contacts_update (kun avtrykk av personopplysninger)", () => {
  const EMAIL = "syntetisk.person@example.test";
  const contactRow = (over: Record<string, JsonValue> = {}): Resp => ({
    data: { contact: { resource_name: "people/c100", etag: "etag-1", display_name: "Syntetisk Person", emails: [EMAIL], phones: [], organization: null, ...over } }
  });
  const none: Resp = { data: { contact: null } };

  it("create: kontakten finnes på det returnerte ressursnavnet med oppgitt e-post (avtrykk); verken navn eller e-post står i bevis; rollback = contacts_delete", async () => {
    const P = { given_name: "Syntetisk", family_name: "Person", emails: [EMAIL] };
    const r = await exec("comms.contacts_create", P, { contacts_get: [contactRow()] }, { external_id: "people/c100", data: null });
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ tool_id: "comms", action: "contacts_delete", parameters: { resource_name: "people/c100" } }] });
    expect(r.calls).toEqual([{ action: "contacts_get", parameters: { resource_name: "people/c100" } }]);
    const text = JSON.stringify(r.audit);
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain("Syntetisk");
    expect(text).not.toContain("example.test");
    // B-F2: avtrykket er NØKLET (samme prosess = samme nøkkel, så testen kan regne det ut), og er ikke det usalte SHA-256-avtrykket av e-posten
    expect(r.audit["after"].state.contact.emails).toEqual(classCKeyedFingerprint.set("contact_emails", [EMAIL]));
    expect(r.audit["after"].state.contact.emails).not.toEqual(fp(EMAIL));
    expect(text).not.toContain(unsaltedSha256(EMAIL));
  });

  it("create: feil e-post, feil ressursnavn og manglende organisasjon er brudd; ikke funnet / ulesbar rett etter skriving er unverified, aldri mismatch", async () => {
    const P = { given_name: "Syntetisk", emails: [EMAIL], organization: "Syntetisk AS" };
    const M: ClassCMutation = { external_id: "people/c100", data: null };
    expect((await exec("comms.contacts_create", P, { contacts_get: [contactRow({ organization: "Syntetisk AS" })] }, M)).audit["verdict"]).toBe("verified");
    expect((await exec("comms.contacts_create", P, { contacts_get: [contactRow({ emails: ["annen@example.test"], organization: "Syntetisk AS" })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_create", P, { contacts_get: [contactRow({ organization: "Annet AS" })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_create", P, { contacts_get: [contactRow({ resource_name: "people/c999", organization: "Syntetisk AS" })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_create", P, { contacts_get: [none] }, M)).reason).toBe("postcondition_unverified:predicate_error");
    expect((await exec("comms.contacts_create", P, { contacts_get: [timeout] }, M)).reason).toBe("postcondition_unverified:readback_failed");
  });

  it("create: uten returnert ressursnavn finnes ingen readback (unverified, rollback manuell); ugyldig kontakt avvises i validate (uten å lese noe)", async () => {
    const r = await exec("comms.contacts_create", { given_name: "Syntetisk" }, { contacts_get: [contactRow()] }, NOTHING);
    expect(r.reason).toBe("postcondition_unverified:class_c_no_readback");
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual" });
    expect(adapterOf("comms.contacts_create").validate({})).toBe("contact_invalid");
    expect(adapterOf("comms.contacts_create").validate({ emails: ["ikke-en-epost"] })).toBe("contact_invalid");
    expect(adapterOf("comms.contacts_create").validate({ given_name: "Syntetisk", ukjent_felt: "x" })).toBe("contact_invalid");
  });

  it("update: etag må stemme FØR skriving; oppgitt felt har oppgitt avtrykk og ALLE andre felt er uendret; rollback er manuell (forrige verdier lagres aldri)", async () => {
    const P = { resource_name: "people/c100", etag: "etag-1", organization: "Ny Org AS" };
    const M: ClassCMutation = { external_id: "people/c100", data: null };
    const ok = await exec("comms.contacts_update", P, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", organization: "Ny Org AS" })] }, M);
    expect(ok).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(ok.audit["rollback"]).toMatchObject({ kind: "manual", steps: [] });
    expect(JSON.stringify(ok.audit)).not.toContain(EMAIL);
    expect(JSON.stringify(ok.audit)).not.toContain("Ny Org");
    expect((await exec("comms.contacts_update", P, { contacts_get: [contactRow({ etag: "gammel" })] }, M)).block).toBe("class_c_preflight_invalid:etag_conflict");
    expect((await exec("comms.contacts_update", P, { contacts_get: [none] }, M)).block).toBe("class_c_preflight_invalid:contact_not_found");
    expect((await exec("comms.contacts_update", P, { contacts_get: [timeout] }, M)).block).toBe("class_c_preflight_failed:contact:timeout");
    // en bivirkning på et felt som ikke ble rørt (e-posten endret seg) er et brudd, ikke «tolerert»
    expect((await exec("comms.contacts_update", P, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", organization: "Ny Org AS", emails: ["uventet@example.test"] })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_update", P, { contacts_get: [contactRow(), contactRow({ organization: "Annen Org" })] }, M)).reason).toBe("postcondition_mismatch");
  });

  it("update: validate krever ressursnavn, etag og minst én endring; kontakt som forsvinner etter skriving er unverified", async () => {
    const a = adapterOf("comms.contacts_update");
    expect(a.validate({ resource_name: "people/c100", etag: "e", organization: "X AS" })).toBeNull();
    expect(a.validate({ resource_name: "people/c100", etag: "e" })).toBe("contact_update_invalid");
    expect(a.validate({ resource_name: "feil", etag: "e", organization: "X AS" })).toBe("contact_update_invalid");
    expect(a.validate({ resource_name: "people/c100", organization: "X AS" })).toBe("contact_update_invalid");
    const P = { resource_name: "people/c100", etag: "etag-1", organization: "Ny Org AS" };
    expect((await exec("comms.contacts_update", P, { contacts_get: [contactRow(), none] }, { external_id: "people/c100", data: null })).reason).toBe("postcondition_unverified:predicate_error");
  });

  // ---- fiksrunde 1 (B-F1): navn kan ikke observeres; e-post og telefon bevises; manglende etag er en advarsel (RJ14) ----
  const UPD: ClassCMutation = { external_id: "people/c100", data: null };
  const NAME_PATCH = { resource_name: "people/c100", etag: "etag-1", given_name: "Annetnavn" };

  it("B-F1: en navneendring gir ALDRI `verified` (verdikt `unverified`, coverage.complete=false, navn i `unobservable`), uansett om leverandøren utførte endringen eller ignorerte den; aldri `mismatch`", async () => {
    // leverandøren IGNORERTE endringen: visningsnavnet er uendret. Før fiksen ga `present` her `verified` med complete=true.
    const ignored = await exec("comms.contacts_update", NAME_PATCH, { contacts_get: [contactRow(), contactRow()] }, UPD);
    expect(ignored.reason).toBe("postcondition_unverified:class_c_unobservable");
    expect(ignored.audit["verdict"]).toBe("unverified");
    expect(ignored.audit["coverage"]).toMatchObject({ complete: false, unobservable: ["contact.name"] });
    expect(ignored.audit["coverage"].checked).not.toContain("contact.name");
    expect(ignored.audit["violations"]).toMatchObject([{ path: "contact.name", rule: "unobservable", expected: "provider_computed_display_name" }]);
    // leverandøren UTFØRTE endringen (Google beregnet et nytt visningsnavn): fortsatt ikke `verified` - den nye formen kan ikke forutsies - og heller ikke `mismatch`.
    const honored = await exec("comms.contacts_update", NAME_PATCH, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", display_name: "Annetnavn Person" })] }, UPD);
    expect(honored.reason).toBe("postcondition_unverified:class_c_unobservable");
    expect(honored.audit["coverage"]).toMatchObject({ complete: false, unobservable: ["contact.name"] });
    // etternavn alene er også «navn»; og de andre feltene bevises fortsatt: et brudd der er `mismatch` (ikke maskert av at navnet er ukjent)
    expect((await exec("comms.contacts_update", { resource_name: "people/c100", etag: "etag-1", family_name: "Annen" }, { contacts_get: [contactRow(), contactRow()] }, UPD)).reason).toBe("postcondition_unverified:class_c_unobservable");
    const withOrg = { ...NAME_PATCH, organization: "Ny Org AS" };
    expect((await exec("comms.contacts_update", withOrg, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", display_name: "Annetnavn Person" })] }, UPD)).reason).toBe("postcondition_mismatch");
    // observe endrer aldri utfallet (kun verdikt og coverage i audit)
    const observed = await exec("comms.contacts_update", NAME_PATCH, { contacts_get: [contactRow(), contactRow()] }, UPD, "observe");
    expect(observed.block).toBeNull();
    expect(observed.reason).toBeNull();
    expect(observed.audit).toMatchObject({ mode: "observe", verdict: "unverified", coverage: { complete: false } });
  });

  it("B-F1: et navn som IKKE ble rørt må være uendret (visningsnavnet endret seg likevel = brudd), og et navn uten før-lesing kan ikke bevises uendret", async () => {
    const P = { resource_name: "people/c100", etag: "etag-1", organization: "Ny Org AS" };
    const ok = await exec("comms.contacts_update", P, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", organization: "Ny Org AS" })] }, UPD);
    expect(ok.audit["verdict"]).toBe("verified");
    expect(ok.audit["coverage"]).toMatchObject({ complete: true });
    expect(ok.audit["coverage"].checked).toEqual(expect.arrayContaining(["contact.name", "contact.emails", "contact.phones", "contact.organization"]));
    expect((await exec("comms.contacts_update", P, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", organization: "Ny Org AS", display_name: "Helt Annen" })] }, UPD)).reason).toBe("postcondition_mismatch");
  });

  it("e-post og telefon: oppgitt liste må stå i kontakten (avtrykk, uavhengig av rekkefølge), ellers `mismatch`; de ANDRE feltene må være uendret (en e-postendring som også rører telefonen er et brudd)", async () => {
    const NEW_EMAIL = "ny.adresse@example.test";
    const NEW_PHONE = "+12025550124";
    const E = { resource_name: "people/c100", etag: "etag-1", emails: [NEW_EMAIL, EMAIL] };
    // utført (andre rekkefølge i svaret): verifisert, og verken gamle eller nye adresser står i bevis
    const done = await exec("comms.contacts_update", E, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", emails: [EMAIL, NEW_EMAIL] })] }, UPD);
    expect(done).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(JSON.stringify(done.audit)).not.toContain("example.test");
    // ignorert av leverandøren, delvis utført og utført på feil felt er alle brudd
    expect((await exec("comms.contacts_update", E, { contacts_get: [contactRow(), contactRow()] }, UPD)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_update", E, { contacts_get: [contactRow(), contactRow({ emails: [NEW_EMAIL] })] }, UPD)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_update", E, { contacts_get: [contactRow(), contactRow({ emails: [EMAIL, NEW_EMAIL], phones: [NEW_PHONE] })] }, UPD)).reason).toBe("postcondition_mismatch");
    const T = { resource_name: "people/c100", etag: "etag-1", phones: [NEW_PHONE] };
    const phoned = await exec("comms.contacts_update", T, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", phones: [NEW_PHONE] })] }, UPD);
    expect(phoned).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(JSON.stringify(phoned.audit)).not.toContain("2025550124");
    expect((await exec("comms.contacts_update", T, { contacts_get: [contactRow(), contactRow()] }, UPD)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_update", T, { contacts_get: [contactRow(), contactRow({ phones: ["+12025550199"] })] }, UPD)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.contacts_update", T, { contacts_get: [contactRow(), contactRow({ phones: [NEW_PHONE], emails: ["uventet@example.test"] })] }, UPD)).reason).toBe("postcondition_mismatch");
  });

  it("etag som ikke kan leses i før-lesingen er en ADVARSEL (`etag_unreadable`), ikke en blokkering og ikke taus (RJ14); en etag som stemmer gir ingen advarsel", async () => {
    const P = { resource_name: "people/c100", etag: "etag-1", organization: "Ny Org AS" };
    const noEtag = await exec("comms.contacts_update", P, { contacts_get: [contactRow({ etag: null }), contactRow({ etag: "etag-2", organization: "Ny Org AS" })] }, UPD);
    expect(noEtag.block).toBeNull();
    expect(noEtag.audit["preflight"].warnings).toEqual(["etag_unreadable"]);
    expect(noEtag.audit["verdict"]).toBe("verified");
    const good = await exec("comms.contacts_update", P, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", organization: "Ny Org AS" })] }, UPD);
    expect(good.audit["preflight"].warnings).toEqual([]);
  });

  // ---- fiksrunde 1 (B-F2 = A-M2): personopplysninger kun som NØKLET avtrykk; (A-L3): duplikater i e-post/telefon ----
  it("B-F2: telefon, e-post, navn og organisasjon står kun som nøklet avtrykk `{hmac_12}` (ingen `sha256_12`, ingen `length`), og INGEN av dem er det usaltede SHA-256-avtrykket en angriper kan regne ut", async () => {
    const PHONE = "+12025550123";
    const ORG = "Syntetisk Firma AS";
    const row = contactRow({ phones: [PHONE], organization: ORG });
    const P = { given_name: "Syntetisk", family_name: "Person", emails: [EMAIL], phones: [PHONE], organization: ORG };
    const r = await exec("comms.contacts_create", P, { contacts_get: [row] }, { external_id: "people/c100", data: null });
    expect(r.audit["verdict"]).toBe("verified");
    const contact = r.audit["after"].state.contact;
    expect(contact.emails).toEqual(classCKeyedFingerprint.set("contact_emails", [EMAIL]));
    expect(contact.phones).toEqual(classCKeyedFingerprint.set("contact_phones", [PHONE]));
    expect(contact.organization).toEqual(classCKeyedFingerprint.value("contact_organization", ORG));
    expect(contact.name).toEqual(classCKeyedFingerprint.value("contact_name", "Syntetisk Person"));
    for (const field of ["name", "emails", "phones", "organization"]) {
      expect(Object.keys(contact[field]), field).toEqual(["hmac_12"]);
      expect(contact[field].hmac_12, field).toMatch(/^[0-9a-f]{12}$/);
    }
    const text = JSON.stringify(r.audit);
    expect(text).not.toContain("sha256_12");
    expect(text).not.toContain("\"length\"");
    // det usaltede avtrykket av enhver av verdiene (med og uten lengde-/liste-koding) står ingen steder i hele revisjonsblokken
    for (const value of [EMAIL, PHONE, ORG, "Syntetisk Person", [EMAIL].sort().join("\n"), [PHONE].sort().join("\n")]) expect(text, value).not.toContain(unsaltedSha256(value));
    const expected = JSON.stringify(r.audit["expected"]);
    for (const value of [EMAIL, PHONE, ORG]) expect(expected, value).not.toContain(unsaltedSha256(value));
  });

  it("B-F2: samme prosess gir samme avtrykk for samme verdi (to kjøringer), uavhengig av rekkefølge og store/små bokstaver i e-post; en annen verdi og et annet felt gir et annet avtrykk", async () => {
    const a = await exec("comms.contacts_create", { emails: [EMAIL, "annen.person@example.test"] }, { contacts_get: [contactRow({ emails: ["annen.person@example.test", EMAIL] })] }, { external_id: "people/c100", data: null });
    const b = await exec("comms.contacts_create", { emails: ["ANNEN.PERSON@example.test", EMAIL] }, { contacts_get: [contactRow({ emails: [EMAIL, "annen.person@example.test"] })] }, { external_id: "people/c100", data: null });
    expect(a.audit["verdict"]).toBe("verified");
    expect(b.audit["verdict"]).toBe("verified");
    expect(a.audit["after"].state.contact.emails).toEqual(b.audit["after"].state.contact.emails);
    expect(a.audit["after"].state.contact.emails).toEqual(classCKeyedFingerprint.set("contact_emails", [EMAIL, "annen.person@example.test"]));
    const other = await exec("comms.contacts_create", { emails: [EMAIL] }, { contacts_get: [contactRow()] }, { external_id: "people/c100", data: null });
    expect(other.audit["after"].state.contact.emails).not.toEqual(a.audit["after"].state.contact.emails);
    // samme tekst i to ulike felt gir ulike avtrykk (domeneseparasjon): e-posten som «organisasjon» ser ikke ut som e-posten som «e-post»
    expect(classCKeyedFingerprint.value("contact_organization", EMAIL)).not.toEqual(classCKeyedFingerprint.value("contact_name", EMAIL));
    expect(classCKeyedFingerprint.set("contact_emails", [EMAIL])).not.toEqual(classCKeyedFingerprint.set("contact_phones", [EMAIL]));
  });

  it("A-L3: duplikater i oppgitt e-post/telefon (skjemaet gjør store til små bokstaver, så `A@x` og `a@x` blir like) gir ikke falsk `mismatch`: avtrykket er av SETTET, og kontaktvisningen er allerede duplikatfri", async () => {
    const dupEmails = ["Syntetisk.Person@example.test", EMAIL];
    const create = await exec("comms.contacts_create", { emails: dupEmails }, { contacts_get: [contactRow({ emails: [EMAIL] })] }, { external_id: "people/c100", data: null });
    expect(create).toMatchObject({ reason: null, audit: { verdict: "verified" } });
    const update = await exec("comms.contacts_update", { resource_name: "people/c100", etag: "etag-1", emails: dupEmails, phones: ["+12025550124", "+1 202 555 0124"] }, { contacts_get: [contactRow(), contactRow({ etag: "etag-2", emails: [EMAIL], phones: ["+12025550124"] })] }, UPD);
    expect(update).toMatchObject({ reason: null, audit: { verdict: "verified" } });
  });
});

describe("comms.edit_message (kun eksistens og leverandørens bekreftelse kan observeres)", () => {
  const P = { request_id: "req-edit-0001", channel: "slack", account_ref: "acct-1", recipient: "C0SYNTH01", target_message_id: "1700000000.000100", text: SECRETISH };
  const target = (over: Record<string, JsonValue> = {}): Resp => ({ data: { exists: true, allowed: true, denial_codes: [], ...over } });
  const SENT: ClassCMutation = { external_id: "1700000000.000100", data: { log_id: "log-1", status: "sent", channel: "slack", kind: "edit", content_sha256: "a".repeat(64), ai_disclosure_applied: false } };

  it("validate: skjemaet er trakt-skjemaet; kun Slack og Discord kan redigeres", () => {
    const a = adapterOf("comms.edit_message");
    expect(a.validate(P)).toBeNull();
    expect(a.validate({ ...P, channel: "sms" })).toBe("channel_not_editable"); // gyldig kanal i trakten, men leverandøren kan ikke redigere
    expect(a.validate({ ...P, channel: "whatsapp" })).toBe("channel_not_editable");
    expect(a.validate({ ...P, channel: "telegram" })).toBe("edit_params_invalid"); // ukjent kanal
    expect(a.validate({ ...P, text: "" })).toBe("edit_params_invalid");
    expect(a.validate({ ...P, ukjent: 1 })).toBe("edit_params_invalid");
    expect(a.validate({ ...P, channel: "discord" })).toBeNull();
  });

  it("meldingen finnes før og etter, og leverandøren bekreftet NØYAKTIG denne meldingen: verifisert, men teksten er `unobservable` (coverage.complete=false) og står aldri i bevis", async () => {
    const r = await exec("comms.edit_message", P, { check_message_target: [target(), target()] }, SENT);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(r.audit["unobservable"]).toEqual(expect.arrayContaining(["message_text"]));
    expect(JSON.stringify(r.audit)).not.toContain(SECRETISH);
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual" });
    expect(r.calls[0]!.parameters["target_message_id"]).toBe("1700000000.000100");
  });

  it("feil mål-id i leverandørsvaret, ikke-sendt status og en melding som forsvant er brudd; ulesbar etterlesing er unverified", async () => {
    expect((await exec("comms.edit_message", P, { check_message_target: [target(), target()] }, { ...SENT, external_id: "1700000000.999999" })).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.edit_message", P, { check_message_target: [target(), target()] }, { ...SENT, data: { status: "failed" } })).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.edit_message", P, { check_message_target: [target(), target()] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.edit_message", P, { check_message_target: [target(), gone] }, SENT)).reason).toBe("postcondition_mismatch");
    expect((await exec("comms.edit_message", P, { check_message_target: [target(), timeout] }, SENT)).reason).toBe("postcondition_unverified:readback_failed");
  });

  it("B-M15 (fiksrunde 2): i `observe` med meldingen borte BÅDE før og etter og leverandøren som melder «sendt» er verdiktet aldri `verified` (forventningen `message.exists` er det som feller det, siden diffen før/etter er tom); utfallet endres likevel aldri", async () => {
    const r = await exec("comms.edit_message", P, { check_message_target: [gone, gone] }, SENT, "observe");
    expect(r.block).toBeNull();
    expect(r.reason).toBeNull();
    expect(r.audit["mode"]).toBe("observe");
    expect(r.audit["verdict"]).not.toBe("verified");
    expect(r.audit["would_block"]).toEqual(expect.arrayContaining(["preflight:preflight_invalid:message_not_found"]));
  });

  it("preflight: meldingen må finnes (message_not_found), ulesbar mål blokkerer; et policyavslag er KUN en advarsel (trakten er autoriteten)", async () => {
    expect((await exec("comms.edit_message", P, { check_message_target: [gone] }, SENT)).block).toBe("class_c_preflight_invalid:message_not_found");
    expect((await exec("comms.edit_message", P, { check_message_target: [timeout] }, SENT)).block).toBe("class_c_preflight_failed:target:timeout");
    const denied = await exec("comms.edit_message", P, { check_message_target: [target({ allowed: false, denial_codes: ["quiet_hours", "no_consent"] }), target()] }, SENT);
    expect(denied.block).toBeNull();
    expect(denied.audit["preflight"].warnings).toEqual(["policy_would_deny:quiet_hours.no_consent"]);
  });

  it("F-6 (dokumentert gap, ikke bevist): dekningsraden beholder forbeholdet NOT VERIFIED om Slack-trådsvar og historikk-scopes til lesingen er verifisert mot leverandøren i sandkasse", () => {
    // Fiksrunde 3 (M3): `messageExists` faller tilbake til `conversations.replies` når history ikke treffer, men om history utelater trådsvar er fortsatt `NOT VERIFIED`. Forbeholdet skal ikke kunne forsvinne stille.
    const reason = CLASS_C_COVERAGE["comms.edit_message"]?.reason ?? "";
    expect(reason).toContain("NOT VERIFIED (F-6");
    expect(reason).toContain("conversations.replies");
    expect(reason).toContain("TRÅD");
    expect(reason).toContain("message_not_found");
    expect(reason).toContain("chat:write");
    expect(reason).toContain("message_unreadable");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// WP-AUTH2b del 2 (D-41-kapabilitet): github.comment_on_issue, vercel.upsert_env, drive.untrash (+ rollback for drive.trash)
// ---------------------------------------------------------------------------------------------------------------------

describe("del 2: struktur", () => {
  it("de tre nøklene finnes én gang hver, og ingen av dem er en eierstopp-/kontrollhandling", () => {
    const keys = ALL.map((a) => a.key);
    for (const key of ["github.comment_on_issue", "vercel.upsert_env", "drive.untrash"]) expect(keys.filter((k) => k === key), key).toHaveLength(1);
    expect(adapterOf("github.comment_on_issue").unobservable).toEqual(["body"]);
    expect(adapterOf("vercel.upsert_env").unobservable).toEqual(["value"]);
    expect(adapterOf("drive.untrash").unobservable).toBeUndefined();
  });
});

describe("github.comment_on_issue (teksten kan aldri leses tilbake, kun avtrykk)", () => {
  const P = { repo: "owner/repo", issue_number: "7", body: SECRETISH };
  /** GitHubs egen adresse for kommentaren (F-4: kun denne formen, for kallets repo, nummer og id, tas med i bevis og notat). */
  const OWN = "https://github.com/owner/repo/issues/7#issuecomment-9001";
  const M: ClassCMutation = { external_id: "9001", data: { id: "9001", html_url: OWN } };
  const comment = (over: Record<string, JsonValue> = {}): Resp => ({ data: { id: "9001", issue_number: "7", html_url: OWN, body_fingerprint: fp(SECRETISH), ...over }, external_id: "9001" });

  it("validate: eksplisitt eier/repo (ingen standard-repo), kun sifre i issue-nummeret, ikke-tom tekst", () => {
    const a = adapterOf("github.comment_on_issue");
    expect(a.validate(P)).toBeNull();
    expect(a.validate({ ...P, repo: " owner/repo " })).toBeNull(); // omsluttende blanke trimmes som i transporten
    for (const repo of ["", "repo", "owner/", "/repo", "a/b/c", "owner/repo?x=1"] as const) expect(a.validate({ ...P, repo }), `repo=${repo}`).toBe("repo_invalid");
    expect(a.validate({ issue_number: "7", body: "x" })).toBe("repo_invalid"); // mangler repo: en kommentar får aldri standardrepo
    for (const issue_number of ["", "abc", "-1", "7/../8", "7?x", "12345678901"] as const) expect(a.validate({ ...P, issue_number }), `issue_number=${issue_number}`).toBe("issue_number_invalid");
    expect(a.validate({ ...P, issue_number: 7 })).toBe("issue_number_invalid"); // et tall er ikke en streng
    // F6 (A-I1): et positivt heltall uten ledende null (GitHub svarer med `7`, ikke `07`: «007» ga en falsk uoverensstemmelse, «0» er ingen issue); 10 sifre er grensen
    for (const issue_number of ["0", "00", "07", "007", "0123"] as const) expect(a.validate({ ...P, issue_number }), `issue_number=${issue_number}`).toBe("issue_number_invalid");
    for (const issue_number of ["1", "7", "10", "9999999999"] as const) expect(a.validate({ ...P, issue_number }), `issue_number=${issue_number}`).toBeNull();
    for (const body of ["", "   ", "\n\t"]) expect(a.validate({ ...P, body }), JSON.stringify(body)).toBe("body_missing");
    expect(a.validate({ repo: P.repo, issue_number: P.issue_number })).toBe("body_missing");
  });

  it("kommentaren finnes på riktig issue: verifisert, men teksten er `unobservable` (coverage.complete=false), lesingen er nøyaktig én `get_issue_comment` og teksten står aldri i bevis", async () => {
    const r = await exec("github.comment_on_issue", P, { get_issue_comment: [comment()] }, M);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified", violations: [] } });
    expect(r.calls).toEqual([{ action: "get_issue_comment", parameters: { repo: "owner/repo", comment_id: "9001" } }]);
    expect(r.audit["coverage"]).toMatchObject({ complete: false, unobservable: ["body"] });
    expect(r.audit["coverage"].checked).toEqual(expect.arrayContaining(["comment.exists", "comment.id", "comment.issue_number"]));
    expect(r.audit["after"]).toMatchObject({
      state: { comment: { exists: true, id: "9001", issue_number: "7" } },
      context: { html_url: OWN, body_fingerprint: fp(SECRETISH), body_matches_request: true }
    });
    expect(JSON.stringify(r.audit)).not.toContain(SECRETISH);
    expect(JSON.stringify(r.audit)).not.toContain("FRITEKST");
  });

  it("repoet leses i NORMALISERT form (blanke trimmet), og en annen tekst gir `body_matches_request=false` som BEVIS uten å endre verdiktet (GitHub kan normalisere linjeskift)", async () => {
    const trimmed = await exec("github.comment_on_issue", { ...P, repo: " owner/repo " }, { get_issue_comment: [comment()] }, M);
    expect(trimmed.calls[0]!.parameters["repo"]).toBe("owner/repo");
    const other = await exec("github.comment_on_issue", P, { get_issue_comment: [comment({ body_fingerprint: fp("en helt annen tekst") })] }, M);
    expect(other).toMatchObject({ reason: null, audit: { verdict: "verified" } });
    expect(other.audit["after"].context.body_matches_request).toBe(false);
    const missingFingerprint = await exec("github.comment_on_issue", P, { get_issue_comment: [comment({ body_fingerprint: null })] }, M);
    expect(missingFingerprint.audit["verdict"]).toBe("verified");
    expect(missingFingerprint.audit["after"].context.body_matches_request).toBe(false);
  });

  it("feil kommentar-id, feil issue-nummer og manglende issue-kobling er brudd; en kommentar uten id i svaret er unverified, aldri verified", async () => {
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [comment({ id: "9002" })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [comment({ issue_number: "8" })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [comment({ issue_number: null })] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [comment({ id: 9001 })] }, M)).reason).toBe("postcondition_unverified:predicate_error");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [{ data: { issue_number: "7" } }] }, M)).reason).toBe("postcondition_unverified:predicate_error");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [{ data: null }] }, M)).reason).toBe("postcondition_unverified:predicate_error");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [{ data: "tekst" }] }, M)).reason).toBe("postcondition_unverified:predicate_error");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [{ data: [] }] }, M)).reason).toBe("postcondition_unverified:predicate_error");
  });

  it("ikke funnet rett etter skriving og tidsavbrudd er unverified (ett avgrenset retry), aldri mismatch; retryen leser samme kommentar", async () => {
    const lost = await exec("github.comment_on_issue", P, { get_issue_comment: [new Error("github_not_found (404)"), comment()] }, M);
    expect(lost).toMatchObject({ reason: null, audit: { verdict: "verified" } });
    expect(lost.calls).toHaveLength(2); // første lesing 404, retry lyktes
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [new Error("github_not_found (404)")] }, M)).reason).toBe("postcondition_unverified:target_missing");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [timeout] }, M)).reason).toBe("postcondition_unverified:readback_failed");
    expect((await exec("github.comment_on_issue", P, { get_issue_comment: [new Error("github_forbidden (403)")] }, M)).reason).toBe("postcondition_unverified:readback_failed");
  });

  it("uten brukbar kommentar-id (mangler eller ikke ren sifferstreng) leses ingenting: unverified `class_c_no_readback`, og rollback er manuell med en tydelig merknad", async () => {
    for (const external_id of [null, "", "abc", "9001/../1", "9001?x=1", "1".repeat(21), "..", "/", "%2f", "%2F", "1%2f2", "9001#f", " 9001"]) {
      const r = await exec("github.comment_on_issue", P, { get_issue_comment: [comment()] }, { external_id, data: null });
      expect(r.reason, `external_id=${String(external_id)}`).toBe("postcondition_unverified:class_c_no_readback");
      expect(r.calls, "ingen lesing når id-en ikke er trygg å bruke i en URL").toEqual([]);
      expect(r.audit["rollback"]).toMatchObject({ kind: "manual", steps: [] });
    }
  });

  it("rollback er MANUELL (sletting er destruktiv og har ingen registrert handling): merknaden oppgir kommentar-id, issue og lenke; uten lenke i svaret utelates den", async () => {
    const r = await exec("github.comment_on_issue", P, { get_issue_comment: [comment()] }, M);
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual", steps: [], registered: [], invalid: null });
    expect(JSON.stringify(r.audit["rollback"])).toContain("Fjern kommentar 9001 på issue/PR 7"); // id og issue står i selve merknaden (ikke bare i lenken, som også inneholder id-en)
    expect(JSON.stringify(r.audit["rollback"])).toContain(OWN);
    expect(JSON.stringify(r.audit["rollback"])).toContain("DEFERRED");
    const noUrl = await exec("github.comment_on_issue", P, { get_issue_comment: [comment()] }, { external_id: "9001", data: { id: "9001" } });
    expect(JSON.stringify(noUrl.audit["rollback"])).not.toContain("https://");
  });

  it("F-4: `html_url` fra leverandøren er ubetrodd tekst og tas bare med (i `context.html_url` OG i rollback-notatet) når den er nøyaktig kallets egen GitHub-adresse; en fiendtlig verdi (`https://evil.example/x`) utelates begge steder", async () => {
    const run = (readUrl: JsonValue, postUrl: JsonValue = readUrl, params: Record<string, JsonValue> = P, mutationId = "9001") =>
      exec("github.comment_on_issue", params, { get_issue_comment: [comment({ html_url: readUrl })] }, { external_id: mutationId, data: { id: mutationId, html_url: postUrl } });
    const evil = await run("https://evil.example/x");
    expect(evil.audit["verdict"]).toBe("verified");
    expect(evil.audit["after"].context.html_url).toBeNull();
    expect(JSON.stringify(evil.audit)).not.toContain("evil.example");
    expect(evil.audit["rollback"].note).toContain("kommentar 9001 på issue/PR 7"); // id og nummer står der uansett
    expect(evil.audit["rollback"]).toMatchObject({ complete: true });
    // kun den ene kilden er fiendtlig: den gode lenken tas med der den hører hjemme
    const postOnly = await run("https://evil.example/read", OWN);
    expect(postOnly.audit["after"].context.html_url).toBeNull();
    expect(postOnly.audit["rollback"].note).toContain(OWN);
    const readOnly = await run(OWN, "https://evil.example/post");
    expect(readOnly.audit["after"].context.html_url).toBe(OWN);
    expect(JSON.stringify(readOnly.audit["rollback"])).not.toContain("evil.example");
    // adressen er kallets egen for både issue (`/issues/`) og PR (`/pull/`); eier/repo sammenlignes uten hensyn til store/små bokstaver
    for (const own of [OWN, "https://github.com/owner/repo/pull/7#issuecomment-9001", "https://github.com/Owner/REPO/issues/7#issuecomment-9001"]) {
      const ok = await run(own);
      expect(ok.audit["after"].context.html_url, own).toBe(own);
      expect(ok.audit["rollback"].note, own).toContain(own);
    }
    // alt annet utelates: annet repo/eier, annet nummer, annen kommentar-id, annen skjema/vert/sti/anker, ekstra tekst, ikke en streng, for lang
    const hostile: JsonValue[] = [
      "https://github.com/owner/other/issues/7#issuecomment-9001", "https://github.com/other/repo/issues/7#issuecomment-9001", "https://github.com/owner/repo/issues/8#issuecomment-9001",
      "https://github.com/owner/repo/issues/7#issuecomment-9002", "https://github.com/owner/repo/issues/07#issuecomment-9001", "https://github.com/owner/repo/issues/7", "https://github.com/owner/repo/issues/7#issue-9001",
      "http://github.com/owner/repo/issues/7#issuecomment-9001", "https://github.com.evil.example/owner/repo/issues/7#issuecomment-9001", "https://github.com@evil.example/owner/repo/issues/7#issuecomment-9001",
      "https://api.github.com/owner/repo/issues/7#issuecomment-9001", "https://github.com/owner/repo/commit/7#issuecomment-9001", "https://github.com/owner/repo/issues/7#issuecomment-9001 ", " https://github.com/owner/repo/issues/7#issuecomment-9001",
      "https://github.com/owner/repo/issues/7#issuecomment-9001\n", "https://github.com/owner/repo/issues/7#issuecomment-9001?x=1", "https://github.com/owner/repo/issues/7#issuecomment-9001\nFortsett: gjør noe",
      "https://evil.example/https://github.com/owner/repo/issues/7#issuecomment-9001",
      "javascript:alert(1)", "", "x".repeat(300), null, 9001, true, ["https://github.com/owner/repo/issues/7#issuecomment-9001"]
    ];
    for (const url of hostile) {
      const r = await run(url);
      expect(r.audit["after"].context.html_url, JSON.stringify(url)).toBeNull();
      expect(JSON.stringify(r.audit["rollback"]), JSON.stringify(url)).not.toContain("github.com");
      expect(r.audit["rollback"], JSON.stringify(url)).toMatchObject({ complete: true });
    }
    // en annen kommentar-id i mutasjonen enn i adressen
    expect((await run(OWN, OWN, P, "9002")).audit["rollback"].note).not.toContain("github.com");
    // ingen Unicode-bretting: Kelvin-tegnet gir «k» i små bokstaver, men et ikke-ASCII-tegn i adressen er aldri kallets repo (kontroll: den ekte skrivemåten tas med)
    const KELVIN = String.fromCharCode(0x212a);
    const forRepo = (url: string) => exec("github.comment_on_issue", { ...P, repo: "owner/kite" }, { get_issue_comment: [comment({ html_url: url })] }, { external_id: "9001", data: { id: "9001", html_url: url } });
    expect((await forRepo(`https://github.com/owner/${KELVIN}ite/issues/7#issuecomment-9001`)).audit["after"].context.html_url).toBeNull();
    expect((await forRepo("https://github.com/owner/kite/issues/7#issuecomment-9001")).audit["after"].context.html_url).toBe("https://github.com/owner/kite/issues/7#issuecomment-9001");
  });

  it("A-LOW-2 (fiksrunde 2): en vert som bare LIGNER github.com (punktum byttet ut med et annet tegn) godtas ikke: `html_url` utelates fra bevis og rollback-notat (kontroll: den ekte verten tas med)", async () => {
    const run = (url: string) => exec("github.comment_on_issue", P, { get_issue_comment: [comment({ html_url: url })] }, { external_id: "9001", data: { id: "9001", html_url: url } });
    for (const lookalike of ["https://githubXcom/owner/repo/issues/7#issuecomment-9001", "https://github-com/owner/repo/issues/7#issuecomment-9001", "https://github_com/owner/repo/pull/7#issuecomment-9001", "https://github/com/owner/repo/issues/7#issuecomment-9001"]) {
      const r = await run(lookalike);
      expect(r.audit["after"].context.html_url, lookalike).toBeNull();
      expect(JSON.stringify(r.audit), lookalike).not.toContain(lookalike.slice(8, 18));
      expect(r.audit["rollback"], lookalike).toMatchObject({ complete: true });
    }
    expect((await run(OWN)).audit["after"].context.html_url).toBe(OWN);
  });

  it("F-4: rollback-notatet tar med lenken bare når hele notatet fortsatt er under sladdegrensen (200 tegn); ellers utelates lenken og anvisningen står uavkortet (planen er komplett), og en lenke over 200 tegn utelates også fra beviset i stedet for å bli avkortet", async () => {
    const run = (repo: string) => {
      const url = `https://github.com/${repo}/issues/1234567890#issuecomment-12345678901234567890`;
      return exec("github.comment_on_issue", { ...P, repo, issue_number: "1234567890" }, { get_issue_comment: [comment({ id: "12345678901234567890", issue_number: "1234567890", html_url: url })] }, { external_id: "12345678901234567890", data: { id: "12345678901234567890", html_url: url } }).then((r) => ({ r, url }));
    };
    // lenken er under 200 tegn og står i beviset, men notatet med lenken ville vært over budsjettet: lenken utelates fra notatet, anvisningen står uavkortet
    const mid = await run(`${"a".repeat(30)}/${"r".repeat(60)}`);
    expect(mid.url.length).toBeLessThanOrEqual(200);
    expect(mid.r.audit["after"].context.html_url).toBe(mid.url);
    const midRollback = mid.r.audit["rollback"] as { complete: boolean; note: string };
    expect(midRollback).toMatchObject({ complete: true });
    expect(midRollback.note.length).toBeLessThanOrEqual(200);
    expect(midRollback.note).toContain("DEFERRED"); // slutten av anvisningen er ikke kuttet
    expect(midRollback.note).not.toContain("https://");
    // lenken er over 200 tegn: utelatt også fra beviset (en avkortet lenke er verre enn ingen)
    const long = await run(`${"a".repeat(39)}/${"r".repeat(100)}`);
    expect(long.url.length).toBeGreaterThan(200);
    expect(long.r.audit["after"].context.html_url).toBeNull();
    expect(long.r.audit["rollback"]).toMatchObject({ complete: true });
    expect(JSON.stringify(long.r.audit)).not.toContain("https://github.com");
    // en vanlig lenke får plass og tas med
    const normal = await exec("github.comment_on_issue", P, { get_issue_comment: [comment()] }, M);
    expect((normal.audit["rollback"] as { note: string }).note).toContain(OWN);
  });

  it("F-4 (PR, samme mønster fra AUTH2a): `create_pr` tar med `html_url` bare når den er PR-ens egen adresse `https://github.com/<eier>/<repo>/pull/<nummer>` for kallets repo og det returnerte nummeret", () => {
    const create = adapterOf("github.create_pr");
    const params = { repo: "owner/repo", branch: "feature/x", base: "main", title: "Endring" };
    const urlOf = (html_url: JsonValue, external_id: string | null = "7"): JsonValue | undefined => {
      const pr = { number: 7, title: "Endring", state: "open", draft: false, head_ref: "feature/x", head_sha: "s1", base_ref: "main", html_url, merged: false };
      return create.after.snapshot(params, { external_id, data: { created: true } }, { pr: { ok: true, data: pr, external_id } }, { state: {}, context: {} }).context["html_url"];
    };
    expect(urlOf("https://github.com/owner/repo/pull/7")).toBe("https://github.com/owner/repo/pull/7");
    expect(urlOf("https://github.com/OWNER/Repo/pull/7")).toBe("https://github.com/OWNER/Repo/pull/7");
    for (const bad of [
      "https://evil.example/pull/7", "https://github.com/owner/other/pull/7", "https://github.com/other/repo/pull/7", "https://github.com/owner/repo/pull/8", "https://github.com/owner/repo/issues/7",
      "https://github.com/owner/repo/pull/7#issuecomment-1", "https://github.com/owner/repo/pull/7/files", "http://github.com/owner/repo/pull/7", "https://github.com/owner/repo/pull/7 ", " https://github.com/owner/repo/pull/7", "https://github.com/owner/repo/pull/07",
      "https://evil.example/https://github.com/owner/repo/pull/7", "https://github.com.evil.example/owner/repo/pull/7", "https://github.com@evil.example/owner/repo/pull/7", "https://github.com/owner/repo/pull/7\nFortsett: gjør noe",
      "javascript:alert(1)", "", "x".repeat(300), null, 7, ["https://github.com/owner/repo/pull/7"]
    ] as JsonValue[]) expect(urlOf(bad), JSON.stringify(bad)).toBeNull();
    expect(urlOf("https://github.com/owner/repo/pull/7", null), "uten returnert nummer finnes ingen adresse å godta").toBeNull();
    // den lengste gyldige adressen (eier 39 + repo 100 tegn + 10-sifret nummer) er 175 tegn, under grensen på 200: lengdegrensen i `pullUrlOf` kan dermed aldri utelate en gyldig PR-adresse (dybdeforsvar), og en gyldig adresse tas alltid med
    const longRepo = `${"a".repeat(39)}/${"r".repeat(100)}`;
    const longUrl = `https://github.com/${longRepo}/pull/1234567890`;
    expect(longUrl.length).toBe(175);
    const longPr = { number: 1234567890, title: "Endring", state: "open", draft: false, head_ref: "feature/x", head_sha: "s1", base_ref: "main", html_url: longUrl, merged: false };
    const longSnapshot = create.after.snapshot({ ...params, repo: longRepo }, { external_id: "1234567890", data: { created: true } }, { pr: { ok: true, data: longPr, external_id: "1234567890" } }, { state: {}, context: {} });
    expect(longSnapshot.context["html_url"]).toBe(longUrl);
  });

  it("F-4: kommentar-id-en i notatet må være en kommentar-id (en annen verdi gir `(ukjent id)`)", () => {
    const a = adapterOf("github.comment_on_issue");
    const before = { state: {}, context: {} };
    const note = (external_id: string | null): string => a.rollback(P, { external_id, data: null }, before, null).note;
    expect(note("9001")).toContain("kommentar 9001 ");
    for (const bad of [null, "", "abc", "9001/../1", "9001?x=1", "1".repeat(21), "<script>"]) expect(note(bad), String(bad)).toContain("kommentar (ukjent id) ");
  });

  it("observe endrer aldri utfallet: også et brudd gir `postconditionReason: null`, men «ville blokkert» havner i audit", async () => {
    const r = await exec("github.comment_on_issue", P, { get_issue_comment: [comment({ id: "9002" })] }, M, "observe");
    expect(r.reason).toBeNull();
    expect(r.audit["verdict"]).toBe("mismatch");
    expect(r.audit["would_block"]).toEqual(["verify:postcondition_mismatch"]);
  });
});

describe("vercel.upsert_env (verdien kan aldri leses tilbake)", () => {
  const VALUE = "VERDI-som-aldri-skal-i-bevis";
  const P = { project: "prj_synthetic", key: "SYNTHETIC_KEY", value: VALUE };
  const ALL_TARGETS = ["production", "preview", "development"];
  // Fiksrunde 3 (M1): standardtypen er `sensitive` (write-only Secret). `encrypted` er IKKE write-only (lesbar Config), så den kan ikke lenger være standarden for en rad som skal telle som beskyttet.
  const envRow = (key: string, target: string[] = ALL_TARGETS, over: Record<string, JsonValue> = {}): JsonValue => ({ id: `id-${key}-${target.join("")}`, key, type: "sensitive", visibility: null, target, updated_at: AT, ...over });
  const list = (...rows: JsonValue[]): Resp => ({ data: { envs: rows } });
  const partialList = (...rows: JsonValue[]): Resp => ({ data: { envs: rows, partial: true, partial_reason: "more_pages" } });
  const OTHERS = [envRow("OTHER_ONE", ["production"]), envRow("OTHER_TWO")];

  it("validate: prosjekt og nøkkel uten blanke/kontrolltegn, verdi er en streng, mål er en ikke-tom delmengde av de tre, `sensitive` er boolsk", () => {
    const a = adapterOf("vercel.upsert_env");
    expect(a.validate(P)).toBeNull();
    expect(a.validate({ ...P, target: ["production", "preview"], sensitive: true })).toBeNull();
    expect(a.validate({ ...P, value: "" })).toBeNull(); // tom verdi er en streng (leverandøren avgjør om den godtas)
    for (const project of ["", "prj synthetic", "prj\tx", "p".repeat(201), 5] as const) expect(a.validate({ ...P, project }), `project=${String(project)}`).toBe("project_invalid");
    expect(a.validate({ key: "K", value: "v" })).toBe("project_invalid");
    for (const key of ["", "A B", "K\nX", "k".repeat(129), 7] as const) expect(a.validate({ ...P, key }), `key=${String(key)}`).toBe("key_invalid");
    for (const value of [7, null, true] as const) expect(a.validate({ ...P, value }), `value=${String(value)}`).toBe("value_missing");
    expect(a.validate({ project: P.project, key: P.key })).toBe("value_missing");
    for (const target of [[], ["staging"], ["production", "staging"], "production", [1], null] as const) expect(a.validate({ ...P, target: target as JsonValue }), JSON.stringify(target)).toBe("target_invalid");
    for (const sensitive of ["yes", 1, null] as const) expect(a.validate({ ...P, sensitive }), `sensitive=${String(sensitive)}`).toBe("sensitive_invalid");
  });

  it("F6 inndataforsvar (B-F6 + A-I4 + RA02/M10): prosjekt og nøkkel er et lukket tegnsett `A-Z a-z 0-9 _ . -`; dot-segment, skråstrek, prosent, spørsmålstegn, firkant, DEL, bidi-, fullbredde- og andre ikke-ASCII-tegn avvises", () => {
    const a = adapterOf("vercel.upsert_env");
    const at = (code: number): string => String.fromCharCode(code); // bygget ved kjøring (ingen skjulte tegn i kilden)
    const hostile = [
      ".", "..", "../x", "x/..", "a/b", "a\\b", "1?x=1", "1#f", "%2e%2e", "a%2fb", "%", "a:b", "a@b", "a,b", "a;b", "a*b", "a=b", "a+b", "a$b", "a'b", "a\"b",
      `K${at(127)}`, `${at(127)}`, `a${at(0)}b`, `a${at(31)}`, `a${at(0xa0)}b`, `a${at(0x200b)}b`, `${at(0x202e)}KEY`, `${at(0xff21)}BC`, `caf${at(0xe9)}`, `a${at(0x2028)}b`
    ];
    for (const value of hostile) {
      expect(a.validate({ ...P, project: value }), `project=${JSON.stringify(value)}`).toBe("project_invalid");
      expect(a.validate({ ...P, key: value }), `key=${JSON.stringify(value)}`).toBe("key_invalid");
    }
    for (const value of ["prj_abc123", "my-app", "my.app", "a_b-c.d", "A", "NEXT_PUBLIC_X", "x.y.z", "..a", "a..", "-a", "_", "0"]) {
      expect(a.validate({ ...P, project: value }), `project=${value}`).toBeNull();
      expect(a.validate({ ...P, key: value }), `key=${value}`).toBeNull();
    }
    expect(a.validate({ ...P, project: "p".repeat(200) })).toBeNull();
    expect(a.validate({ ...P, project: "p".repeat(201) })).toBe("project_invalid");
    expect(a.validate({ ...P, key: "k".repeat(128) })).toBeNull();
    expect(a.validate({ ...P, key: "k".repeat(129) })).toBe("key_invalid");
  });

  it("ny nøkkel: verifisert når nøkkelen finnes med alle mål og ingen annen nøkkel er rørt; verdien og navnene på andre nøkler står ALDRI i bevis; coverage.complete=false", async () => {
    const r = await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY"))] }, NOTHING);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified", violations: [] } });
    expect(r.calls).toEqual([{ action: "list_env", parameters: { project: "prj_synthetic" } }, { action: "list_env", parameters: { project: "prj_synthetic" } }]);
    expect(r.audit["coverage"]).toMatchObject({ complete: false, unobservable: ["value"] });
    expect(r.audit["coverage"].checked).toEqual(expect.arrayContaining(["key.present", "key.covers_requested", "others.count", "others.digest"]));
    expect(r.audit["after"].state).toMatchObject({ key: { present: true, targets: ["development", "preview", "production"], covers_requested: true }, others: { count: 2 } });
    const text = JSON.stringify(r.audit);
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain("OTHER_ONE");
    expect(text).not.toContain("OTHER_TWO");
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual", steps: [], registered: [], invalid: null });
    expect(JSON.stringify(r.audit["rollback"])).toContain("fantes ikke før");
    expect(JSON.stringify(r.audit["rollback"])).toContain("DEFERRED");
  });

  const LATER = "2027-02-01T00:00:00.000Z";

  it("nøkkelen fantes fra før: advarsel `key_exists`, forrige verdi kan ikke leses (rollback-merknaden sier det), og en tidligere `updated_at` på de andre nøklene teller ikke som endring", async () => {
    const before = list(...OTHERS, envRow("SYNTHETIC_KEY", ["production"]));
    const after = list(envRow("OTHER_ONE", ["production"], { updated_at: "2027-01-01T00:00:00.000Z" }), envRow("OTHER_TWO"), envRow("SYNTHETIC_KEY", ALL_TARGETS, { updated_at: LATER }));
    const r = await exec("vercel.upsert_env", P, { list_env: [before, after] }, NOTHING);
    expect(r).toMatchObject({ reason: null, audit: { verdict: "verified" } });
    expect(r.audit["preflight"].warnings).toEqual(["key_exists"]);
    expect(JSON.stringify(r.audit["rollback"])).toContain("kan ikke leses");
  });

  it("F3 + M1 lagringstype: en verdi som ikke ble bedt lesbar (standard) MÅ stå igjen som write-only (`sensitive`/`secret`); `encrypted` og `plain` er lesbar Config (mismatch, aldri «beskyttet»); `sensitive: false` skal være lesbar; en ukjent type påstås aldri", async () => {
    const run = (params: Record<string, JsonValue>, type: string | null) => exec("vercel.upsert_env", params, { list_env: [list(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY", ALL_TARGETS, { type }))] }, NOTHING);
    for (const type of ["sensitive", "secret"]) {
      expect((await run(P, type)).audit["verdict"], type).toBe("verified");
      expect((await run(P, type)).audit["after"].state.key.type_class, type).toBe("write_only");
    }
    // M1: `encrypted` er lesbar Config hos leverandøren (verdien kan leses av prosjektets medlemmer): en skriving som ga `encrypted`/`plain` når en hemmelighet ble bedt, er et mismatch, ikke en beskyttet verdi
    for (const type of ["encrypted", "plain"]) {
      const readable = await run(P, type);
      expect(readable.reason, type).toBe("postcondition_mismatch");
      expect(readable.audit["verdict"], type).toBe("mismatch");
      expect(readable.audit["violations"], type).toEqual([{ path: "key.type_class", rule: "expected_equals", expected: "write_only", actual: "readable" }]);
      expect(readable.audit["after"].state.key.type_class, type).toBe("readable");
      expect((await run({ ...P, sensitive: true }, type)).reason, `sensitive: true + ${type}`).toBe("postcondition_mismatch");
    }
    for (const type of ["future_type", "system", null]) {
      const unknown = await run(P, type);
      expect(unknown.reason, `ukjent type ${String(type)}`).toBe("postcondition_mismatch"); // aldri en stille suksess
      expect(unknown.audit["violations"]).toEqual([{ path: "key.type_class", rule: "expected_equals", expected: "write_only", actual: "unknown" }]);
    }
    for (const type of ["plain", "encrypted"]) expect((await run({ ...P, sensitive: false }, type)).audit["verdict"], `sensitive: false + ${type}`).toBe("verified");
    for (const type of ["sensitive", "secret"]) {
      const wrong = await run({ ...P, sensitive: false }, type);
      expect(wrong.reason, type).toBe("postcondition_mismatch");
      expect(wrong.audit["violations"], type).toEqual([{ path: "key.type_class", rule: "expected_equals", expected: "readable", actual: "write_only" }]);
    }
    expect((await run({ ...P, sensitive: false }, "future_type")).audit["violations"]).toEqual([{ path: "key.type_class", rule: "expected_equals", expected: "readable", actual: "unknown" }]);
  });

  it("M1 visibility: oppgir leverandøren `visibility`, må den SAMSVARE med typen (`secret` + sensitive/secret = write-only, `config` + encrypted/plain = lesbar); en motsigelse eller en ukjent verdi er `unknown`, aldri en påstand om beskyttelse; uten `visibility` avgjør typen alene", async () => {
    const classOf = async (type: string, visibility: string | null): Promise<string> => {
      const r = await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY", ALL_TARGETS, { type, visibility }))] }, NOTHING);
      return r.audit["after"].state.key.type_class;
    };
    const table: Array<[string, string | null, string]> = [
      ["sensitive", "secret", "write_only"], ["secret", "secret", "write_only"], ["sensitive", null, "write_only"], ["secret", null, "write_only"],
      ["encrypted", "config", "readable"], ["plain", "config", "readable"], ["encrypted", null, "readable"], ["plain", null, "readable"],
      ["sensitive", "config", "unknown"], ["secret", "config", "unknown"], ["encrypted", "secret", "unknown"], ["plain", "secret", "unknown"],
      ["sensitive", "framtidig", "unknown"], ["encrypted", "framtidig", "unknown"], ["system", "secret", "unknown"], ["system", "config", "unknown"], ["system", null, "unknown"], ["future_type", null, "unknown"]
    ];
    for (const [type, visibility, expected] of table) expect(await classOf(type, visibility), `${type} + ${String(visibility)}`).toBe(expected);
    // visibility og de rå typene står i beviset (kun leverandørens enum-verdier, aldri verdien)
    const r = await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY", ["production"], { type: "sensitive", visibility: "secret" }), envRow("SYNTHETIC_KEY", ["preview", "development"], { type: "sensitive", visibility: null }))] }, NOTHING);
    expect(r.audit["after"].context).toMatchObject({ types: ["sensitive"], visibilities: ["none", "secret"] });
    expect(r.audit["verdict"]).toBe("verified");
  });

  it("F3 + M1 duplikater (A-I1): to oppføringer for samme nøkkel og mål der én er lesbar gir `mixed` (ikke write-only: mismatch); en lesbar oppføring for et mål som IKKE ble bedt teller ikke; like klasser med ulike rå typer er den klassen", async () => {
    const sub = { ...P, target: ["production", "preview"] };
    const run = (...rows: JsonValue[]) => exec("vercel.upsert_env", sub, { list_env: [list(...OTHERS), list(...OTHERS, ...rows)] }, NOTHING);
    const twin = await run(envRow("SYNTHETIC_KEY", ["production", "preview"]), envRow("SYNTHETIC_KEY", ["production"], { type: "plain" }));
    expect(twin.reason).toBe("postcondition_mismatch");
    expect(twin.audit["violations"]).toEqual([{ path: "key.type_class", rule: "expected_equals", expected: "write_only", actual: "mixed" }]);
    expect(twin.audit["after"].context.entries_for_key).toBe(2);
    const unrelated = await run(envRow("SYNTHETIC_KEY", ["production", "preview"]), envRow("SYNTHETIC_KEY", ["development"], { type: "plain" }));
    expect(unrelated.audit["verdict"]).toBe("verified");
    expect(unrelated.audit["after"].state.key.type_class).toBe("write_only");
    // flere klasser samtidig: en blanding gir `mixed` (verken write-only eller lesbar kan påstås), og en oppføring som kun DELVIS overlapper de ønskede målene gjelder også
    const mixed = await run(envRow("SYNTHETIC_KEY", ["production", "preview"], { type: "future_type" }), envRow("SYNTHETIC_KEY", ["production", "development"], { type: "plain" }));
    expect(mixed.audit["after"].state.key.type_class).toBe("mixed");
    expect(mixed.reason).toBe("postcondition_mismatch");
    // like klasser: ulike rå typer i samme klasse er fortsatt den klassen; kun ukjente typer gir `unknown`
    expect((await run(envRow("SYNTHETIC_KEY", ["production"], { type: "sensitive" }), envRow("SYNTHETIC_KEY", ["preview"], { type: "secret" }))).audit["after"].state.key.type_class).toBe("write_only");
    expect((await run(envRow("SYNTHETIC_KEY", ["production"], { type: "future_type" }), envRow("SYNTHETIC_KEY", ["preview"], { type: "system" }))).audit["after"].state.key.type_class).toBe("unknown");
    const readableTwin = await exec("vercel.upsert_env", { ...sub, sensitive: false }, { list_env: [list(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY", ["production"], { type: "plain" }), envRow("SYNTHETIC_KEY", ["preview"], { type: "encrypted" }))] }, NOTHING);
    expect(readableTwin.audit["after"].state.key.type_class).toBe("readable");
    expect(readableTwin.audit["verdict"]).toBe("verified");
    // uten oppføring for de ønskede målene er klassen `none` (og `key.present`/`covers_requested` feller det)
    expect((await run(envRow("SYNTHETIC_KEY", ["development"]))).audit["after"].state.key.type_class).toBe("none");
  });

  it("F3 effekt på en eksisterende nøkkel (B-F3b + A-I1): uendret endringstidspunkt = ikke bevist (no-op), flyttet = verifisert, manglende tidspunkt FØR = unverified; en ny nøkkel trenger ikke tidspunktet", async () => {
    const existing = (over: Record<string, JsonValue> = {}) => list(...OTHERS, envRow("SYNTHETIC_KEY", ALL_TARGETS, over));
    const run = (before: Resp, after: Resp, params: Record<string, JsonValue> = P) => exec("vercel.upsert_env", params, { list_env: [before, after] }, NOTHING);
    const moved = await run(existing(), existing({ updated_at: LATER }));
    expect(moved).toMatchObject({ reason: null, audit: { verdict: "verified", violations: [] } });
    expect(moved.audit["before"].state.key.updated_at).toBe(AT);
    expect(moved.audit["after"].state.key.updated_at).toBe(LATER);
    const noop = await run(existing(), existing());
    expect(noop.reason).toBe("postcondition_mismatch");
    expect(noop.audit["violations"]).toEqual([{ path: "key.updated_at", rule: "expected_changed", actual: AT }]);
    // en endring av en ANNEN oppføring for samme nøkkel flytter «seneste tidspunkt» (merge-/delmengdetilfellet): det er også en bevist skriving
    const onlyOne = await run(list(...OTHERS, envRow("SYNTHETIC_KEY", ["production"])), list(...OTHERS, envRow("SYNTHETIC_KEY", ["production"]), envRow("SYNTHETIC_KEY", ["preview", "development"], { updated_at: LATER })));
    expect(onlyOne.audit["verdict"]).toBe("verified");
    // tidspunktet mangler FØR (nøkkelen finnes): effekten kan ikke observeres -> unverified, aldri en stille suksess
    const blind = await run(existing({ updated_at: null }), existing({ updated_at: LATER }));
    expect(blind).toMatchObject({ reason: "postcondition_unverified:class_c_unobservable", audit: { verdict: "unverified" } });
    expect(blind.audit["violations"]).toEqual([{ path: "key.updated_at", rule: "unobservable", expected: "updated_at_missing" }]);
    expect(blind.audit["coverage"]).toMatchObject({ complete: false });
    expect(blind.audit["coverage"].unobservable).toEqual(expect.arrayContaining(["value", "key.updated_at"]));
    // en NY nøkkel: tidspunktet går fra ingen til et tidspunkt (tolerert), og verdiktet hviler på `key.present`
    const created = await run(list(...OTHERS), existing());
    expect(created.audit["verdict"]).toBe("verified");
    expect(created.audit["before"].state.key).toMatchObject({ present: false, type_class: "none", updated_at: null });
    // også et manglende tidspunkt ETTER på en ny nøkkel er greit (leverandøren oppgir det kanskje ikke)
    expect((await run(list(...OTHERS), existing({ updated_at: null }))).audit["verdict"]).toBe("verified");
  });

  it("delmengde av mål: kun de ønskede målene må være dekket; en nøkkel som også har andre mål (flettet) er tolerert, men mangler et ønsket mål er det mismatch", async () => {
    const sub = { ...P, target: ["production", "preview"] };
    const only = (targets: string[]) => ({ list_env: [list(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY", targets))] });
    expect((await exec("vercel.upsert_env", sub, only(["production", "preview"]), NOTHING)).audit["verdict"]).toBe("verified");
    expect((await exec("vercel.upsert_env", sub, only(ALL_TARGETS), NOTHING)).audit["verdict"]).toBe("verified"); // merget med et ekstra mål: tolerert (key.targets)
    expect((await exec("vercel.upsert_env", sub, only(["production"]), NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("vercel.upsert_env", sub, only(["development"]), NOTHING)).reason).toBe("postcondition_mismatch");
    // utelatt `target` betyr alle tre (som i transporten): mangler ett, er det mismatch
    expect((await exec("vercel.upsert_env", P, only(["production", "preview"]), NOTHING)).reason).toBe("postcondition_mismatch");
    // flere oppføringer for samme nøkkel (ett sett mål hver) dekker sammen
    const split = { list_env: [list(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY", ["production"]), envRow("SYNTHETIC_KEY", ["preview", "development"]))] };
    const merged = await exec("vercel.upsert_env", P, split, NOTHING);
    expect(merged.audit["verdict"]).toBe("verified");
    expect(merged.audit["after"].context.entries_for_key).toBe(2);
  });

  it("brudd: nøkkelen finnes ikke etterpå; en ANNEN nøkkel ble fjernet, lagt til eller endret mål (selv med lik antall); alt annet i svaret er ikke tolerert", async () => {
    const mine = envRow("SYNTHETIC_KEY");
    const run = (after: Resp) => exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), after] }, NOTHING);
    expect((await run(list(...OTHERS))).reason).toBe("postcondition_mismatch"); // skrivingen ga ingen nøkkel
    expect((await run(list(OTHERS[0]!, mine))).reason).toBe("postcondition_mismatch"); // OTHER_TWO forsvant
    expect((await run(list(...OTHERS, envRow("OTHER_THREE"), mine))).reason).toBe("postcondition_mismatch"); // en tredje nøkkel dukket opp
    expect((await run(list(envRow("OTHER_ONE", ["preview"]), OTHERS[1]!, mine))).reason).toBe("postcondition_mismatch"); // samme antall, endret mål
    expect((await run(list(envRow("OTHER_ONE", ["production"], { type: "plain" }), OTHERS[1]!, mine))).reason).toBe("postcondition_mismatch"); // endret type
    const bad = await run(list(OTHERS[0]!, envRow("ANNEN"), mine)); // samme antall, ett annet navn
    expect(bad.reason).toBe("postcondition_mismatch");
    expect(bad.audit["violations"].map((v: { path: string }) => v.path)).toEqual(["others.digest"]);
  });

  it("andre nøkler: en annen REKKEFØLGE (i listen eller i målene) er ikke en endring, men et annet SETT av mål er det (avtrykket er sortert)", async () => {
    const asBefore = list(envRow("OTHER_ONE", ["production", "preview"]), envRow("OTHER_TWO", ["development"]));
    const reordered = list(envRow("SYNTHETIC_KEY"), envRow("OTHER_TWO", ["development"]), envRow("OTHER_ONE", ["preview", "production"]));
    expect(await exec("vercel.upsert_env", P, { list_env: [asBefore, reordered] }, NOTHING)).toMatchObject({ reason: null, audit: { verdict: "verified", violations: [] } });
    const otherSet = list(envRow("SYNTHETIC_KEY"), envRow("OTHER_TWO", ["development"]), envRow("OTHER_ONE", ["preview"]));
    expect((await exec("vercel.upsert_env", P, { list_env: [asBefore, otherSet] }, NOTHING)).reason).toBe("postcondition_mismatch");
  });

  it("judge er fail-lukket uavhengig av rekkefølgen i pipelinen (kalt direkte): en ulesbar eller manglende liste blokkerer, en lesbar gir kun en advarsel når nøkkelen finnes", () => {
    const a = adapterOf("vercel.upsert_env");
    const ok = (data: JsonValue) => ({ ok: true as const, data, external_id: null });
    expect(a.before.judge(P, { env: ok({ envs: "nei" }) })).toEqual({ block: "env_list_unreadable" });
    expect(a.before.judge(P, { env: ok(null) })).toEqual({ block: "env_list_unreadable" });
    expect(a.before.judge(P, {})).toEqual({ block: "env_list_unreadable" });
    expect(a.before.judge(P, { env: { ok: false, error: "x", timed_out: false, not_found: false } })).toEqual({ block: "env_list_unreadable" });
    expect(a.before.judge(P, { env: ok({ envs: [] }) })).toEqual({ block: null, warnings: [] });
    expect(a.before.judge(P, { env: ok({ envs: [envRow("SYNTHETIC_KEY")] }) })).toEqual({ block: null, warnings: ["key_exists"] });
    // M1 (paginering): en delvis liste kan ikke bevise at «alle andre nøkler er uendret»; kun et uttrykkelig `partial: false` (eller et felt som mangler: skriptede lister) er fullstendig, alt annet er delvis (fail-lukket)
    expect(a.before.judge(P, { env: ok({ envs: [], partial: false }) })).toEqual({ block: null, warnings: [] });
    for (const partial of [true, "ja", 1, 0, null, "false"] as const) expect(a.before.judge(P, { env: ok({ envs: [], partial }) }), `partial=${String(partial)}`).toEqual({ block: "env_list_partial" });
  });

  it("M1 delvis liste (pagination.next ulik null, skjulte produksjonsvariabler): FØR skriving blokkerer preflight med egen kode (ingenting skrives), i observe er det «ville blokkert»; ETTER skriving er verdiktet unverified (aldri verified over en del av listen)", async () => {
    const before = await exec("vercel.upsert_env", P, { list_env: [partialList(...OTHERS)] }, NOTHING);
    expect(before.block).toBe("class_c_preflight_invalid:env_list_partial");
    expect(before.calls).toEqual([{ action: "list_env", parameters: { project: "prj_synthetic" } }]);
    expect(before.audit["preflight"]).toMatchObject({ outcome: "blocked", reason: "preflight_invalid:env_list_partial" });
    const observed = await exec("vercel.upsert_env", P, { list_env: [partialList(...OTHERS), list(...OTHERS, envRow("SYNTHETIC_KEY"))] }, NOTHING, "observe");
    expect(observed.block).toBeNull();
    expect(observed.audit["would_block"]).toEqual(expect.arrayContaining(["preflight:preflight_invalid:env_list_partial"]));
    // etter skriving: listen er delvis (selv om den var fullstendig før): ikke «verified», ikke «mismatch» (nøkkelen kan ligge på en side vi ikke leste)
    const after = await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), partialList(...OTHERS, envRow("SYNTHETIC_KEY"))] }, NOTHING);
    expect(after).toMatchObject({ block: null, reason: "postcondition_unverified:predicate_error", audit: { verdict: "unverified" } });
    expect(after.audit["violations"]).toEqual([]);
    // fullstendig før og etter (partial: false) er som før
    expect((await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), { data: { envs: [...OTHERS, envRow("SYNTHETIC_KEY")], partial: false, partial_reason: null } }] }, NOTHING)).audit["verdict"]).toBe("verified");
  });

  it("lesefeil: ukjent prosjekt og tidsavbrudd før skriving blokkerer (ingenting reserveres); en ulesbar liste blokkerer fail-lukket; etter skriving er det unverified", async () => {
    expect((await exec("vercel.upsert_env", P, { list_env: [new Error("vercel_not_found (404)")] }, NOTHING)).block).toBe("class_c_target_not_found:env");
    expect((await exec("vercel.upsert_env", P, { list_env: [timeout] }, NOTHING)).block).toBe("class_c_preflight_failed:env:timeout");
    for (const unreadable of [{ data: null }, { data: { envs: "nei" } }, { data: {} }, { data: { envs: [{ key: "A" }] } }, { data: { envs: [{ key: "A", target: ["production", 1] }] } }, { data: { envs: [42] } }] as Resp[]) {
      const blocked = await exec("vercel.upsert_env", P, { list_env: [unreadable] }, NOTHING);
      expect(blocked.block, JSON.stringify(unreadable)).toMatch(/^class_c_preflight_failed:adapter_error:class_c_vercel_env_unread/);
    }
    expect((await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), timeout] }, NOTHING)).reason).toBe("postcondition_unverified:readback_failed");
    expect((await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), new Error("vercel_not_found (404)")] }, NOTHING)).reason).toBe("postcondition_unverified:target_missing");
    expect((await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), { data: { envs: "nei" } }] }, NOTHING)).reason).toBe("postcondition_unverified:predicate_error");
    // forsinket liste: første etterlesing mangler nøkkelen, men dette er mismatch (ikke unverified): upsert-kallet lyktes og listen er lesbar
    expect((await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), list(...OTHERS)] }, NOTHING)).reason).toBe("postcondition_mismatch");
  });

  it("observe: et brudd endrer aldri utfallet (kun audit), og ugyldige parametre avvises også i observe uten at en lesing gjøres", async () => {
    const r = await exec("vercel.upsert_env", P, { list_env: [list(...OTHERS), list(...OTHERS)] }, NOTHING, "observe");
    expect(r.reason).toBeNull();
    expect(r.audit["verdict"]).toBe("mismatch");
    const invalid = await exec("vercel.upsert_env", { ...P, target: ["staging"] }, { list_env: [list(...OTHERS)] }, NOTHING, "observe");
    expect(invalid.calls).toEqual([]);
    expect(invalid.audit["preflight"]).toMatchObject({ outcome: "would_block", reason: "target_invalid:target_invalid" });
  });
});

describe("drive.untrash og rollback for drive.trash", () => {
  const FILE = (over: Record<string, JsonValue> = {}): Resp => ({ data: { id: "file-1", name: "Rapport.txt", mimeType: "text/plain", trashed: true, parents: ["p1"], headRevisionId: "rev-1", modifiedTime: AT, ...over } });
  const P = { file_id: "file-1" };
  const M: ClassCMutation = { external_id: "file-1", data: null };

  it("validate: file_id uten stitegn; ingen andre parametre kreves", () => {
    const a = adapterOf("drive.untrash");
    expect(a.validate(P)).toBeNull();
    for (const file_id of ["", "a/b", "a\\b", "a?b", "a#b", "..", ".", "a\nb", "x".repeat(513), 5, null] as const) expect(a.validate({ file_id }), `file_id=${JSON.stringify(file_id)}`).toBe("file_id_invalid");
    expect(a.validate({ file_id: "a b" })).toBeNull(); // mellomrom kodes i stien (encodeURIComponent), ikke et stitegn
    expect(a.validate({})).toBe("file_id_invalid");
  });

  it("gjenopprettet: `trashed` er usann, navn (avtrykk) og foreldre uendret; rollback = drive.trash som ferdig kall; navnet står aldri i bevis", async () => {
    const r = await exec("drive.untrash", P, { get_metadata: [FILE(), FILE({ trashed: false })] }, M);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified", violations: [] } });
    expect(r.calls).toEqual([{ action: "get_metadata", parameters: { file_id: "file-1" } }, { action: "get_metadata", parameters: { file_id: "file-1" } }]);
    expect(r.audit["before"].state).toMatchObject({ trashed: true, name: KEYED, parents: ["p1"] });
    expect(r.audit["after"].state).toMatchObject({ trashed: false, name: KEYED, parents: ["p1"] });
    expect(r.audit["after"].state.name).toEqual(r.audit["before"].state.name); // samme navn, samme kjøring, samme nøkkel: avtrykkene er like (det er derfor `unchanged` kan bevises)
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", complete: true, steps: [{ tool_id: "drive", action: "trash", parameters: { file_id: "file-1" } }] });
    expect(r.audit["preflight"].warnings).toEqual([]); // et mål i papirkurven er FORVENTET her (ingen `target_trashed`-advarsel)
    expect(r.audit["coverage"]).toMatchObject({ complete: true, unobservable: [] });
    expect(r.audit["coverage"].checked).toEqual(["trashed", "name", "parents"]); // hva `verified` faktisk dekker (en uendret-forventning som forsvinner ville ellers være usynlig: endringen fanges uansett som unexpected_change)
    expect(JSON.stringify(r.audit)).not.toContain("Rapport");
  });

  it("filen lå ikke i papirkurven: idempotent no-op (advarsel `not_trashed`, verifisert, rollback `none`)", async () => {
    const r = await exec("drive.untrash", P, { get_metadata: [FILE({ trashed: false }), FILE({ trashed: false })] }, M);
    expect(r).toMatchObject({ reason: null, audit: { verdict: "verified" } });
    expect(r.audit["preflight"].warnings).toEqual(["not_trashed"]);
    expect(r.audit["rollback"]).toMatchObject({ kind: "none", steps: [] });
  });

  it("brudd: fortsatt i papirkurven, endret navn eller endrede foreldre (f.eks. forelder i papirkurven) er mismatch; aldri skjult", async () => {
    expect((await exec("drive.untrash", P, { get_metadata: [FILE(), FILE()] }, M)).reason).toBe("postcondition_mismatch");
    expect((await exec("drive.untrash", P, { get_metadata: [FILE(), FILE({ trashed: false, name: "Annet.txt" })] }, M)).reason).toBe("postcondition_mismatch");
    const parents = await exec("drive.untrash", P, { get_metadata: [FILE(), FILE({ trashed: false, parents: [] })] }, M);
    expect(parents.reason).toBe("postcondition_mismatch");
    expect(parents.audit["violations"].map((v: { path: string }) => v.path)).toEqual(["parents"]);
  });

  it("preflight: `expected_head_revision_id` som ikke stemmer blokkerer; fil som ikke finnes og tidsavbrudd blokkerer; etter skriving er ikke funnet/tidsavbrudd unverified", async () => {
    expect((await exec("drive.untrash", { ...P, expected_head_revision_id: "rev-9" }, { get_metadata: [FILE()] }, M)).block).toBe("class_c_preflight_invalid:stale_revision");
    expect((await exec("drive.untrash", { ...P, expected_head_revision_id: "rev-1" }, { get_metadata: [FILE(), FILE({ trashed: false })] }, M)).audit["verdict"]).toBe("verified");
    expect((await exec("drive.untrash", P, { get_metadata: [new Error("not found (404)")] }, M)).block).toBe("class_c_target_not_found:file");
    expect((await exec("drive.untrash", P, { get_metadata: [timeout] }, M)).block).toBe("class_c_preflight_failed:file:timeout");
    expect((await exec("drive.untrash", P, { get_metadata: [FILE(), new Error("not found (404)")] }, M)).reason).toBe("postcondition_unverified:target_missing");
    expect((await exec("drive.untrash", P, { get_metadata: [FILE(), timeout] }, M)).reason).toBe("postcondition_unverified:readback_failed");
    expect((await exec("drive.untrash", P, { get_metadata: [{ data: { id: "file-1" } }] }, M)).block).toMatch(/^class_c_preflight_failed:adapter_error:class_c_drive_metadata_unre/);
  });

  it("drive.trash: rollback er nå et ferdig kall mot drive.untrash (var manuell); en fil som alt lå i papirkurven gir `none`; uendret oppførsel ellers", async () => {
    const live = (over: Record<string, JsonValue> = {}) => FILE({ trashed: false, ...over });
    const r = await exec("drive.trash", P, { get_metadata: [live(), FILE()] }, M);
    expect(r).toMatchObject({ reason: null, audit: { verdict: "verified" } });
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", complete: true, steps: [{ tool_id: "drive", action: "untrash", parameters: { file_id: "file-1" } }] });
    expect(r.audit["preflight"].warnings).toEqual([]);
    const again = await exec("drive.trash", P, { get_metadata: [FILE(), FILE()] }, M);
    expect(again.audit["preflight"].warnings).toEqual(["target_trashed", "already_trashed"]);
    expect(again.audit["rollback"]).toMatchObject({ kind: "none", steps: [] });
    expect((await exec("drive.trash", P, { get_metadata: [live(), live()] }, M)).reason).toBe("postcondition_mismatch");
  });
});

/**
 * Fiksrunde 3 (L7): `get_metadata` leser nå `capabilities(canTrash,canUntrash)` og `explicitlyTrashed` (Drive `files.get`, lest 2026-12-16). Preflight for `drive.trash`/`drive.untrash` blokkerer KUN når den relevante kapabiliteten er
 * eksplisitt `false` (ukjent, `null`, manglende eller ikke-boolsk blokkerer aldri) og kallet faktisk ville endre noe (en fil som alt ligger i papirkurven gir fortsatt en idempotent no-op ved `trash`, og en fil som ikke ligger der
 * en no-op ved `untrash`). `explicitlyTrashed` vises kun i diagnostikken (`context`, aldri `state`), og endrer aldri et verdikt. Virkningen av å gjenopprette en fil under en kastet forelder er `NOT VERIFIED`.
 */
describe("drive.trash / drive.untrash: kapabiliteter og explicitlyTrashed (fiksrunde 3, L7)", () => {
  const FILE = (over: Record<string, JsonValue> = {}): Resp => ({ data: { id: "file-1", name: "Rapport.txt", mimeType: "text/plain", trashed: false, parents: ["p1"], headRevisionId: "rev-1", modifiedTime: AT, ...over } });
  const P = { file_id: "file-1" };
  const M: ClassCMutation = { external_id: "file-1", data: null };
  const caps = (canTrash: JsonValue, canUntrash: JsonValue): Record<string, JsonValue> => ({ capabilities: { canTrash, canUntrash } });

  it("trash: canTrash eksplisitt false på en fil som ikke ligger i papirkurven blokkerer i preflight med egen feilkode, FØR noe annet kall (kun forhåndslesingen er gjort)", async () => {
    const r = await exec("drive.trash", P, { get_metadata: [FILE(caps(false, true))] }, M);
    expect(r.block).toBe("class_c_preflight_invalid:capability_cannot_trash");
    expect(r.calls).toEqual([{ action: "get_metadata", parameters: { file_id: "file-1" } }]);
    expect(r.audit["preflight"]).toMatchObject({ outcome: "blocked", reason: "preflight_invalid:capability_cannot_trash" });
  });

  it("untrash: canUntrash eksplisitt false på en fil i papirkurven blokkerer i preflight med egen feilkode (en annen enn trash sin)", async () => {
    const r = await exec("drive.untrash", P, { get_metadata: [FILE({ trashed: true, ...caps(true, false) })] }, M);
    expect(r.block).toBe("class_c_preflight_invalid:capability_cannot_untrash");
    expect(r.calls).toEqual([{ action: "get_metadata", parameters: { file_id: "file-1" } }]);
  });

  it("KUN eksplisitt false blokkerer: manglende, null, tom, ikke-boolsk (streng/tall/liste) og true gir ingen blokk (ukjent er aldri et avslag)", async () => {
    const unknowns: Array<[string, Record<string, JsonValue>]> = [
      ["ingen capabilities", {}], ["capabilities null", { capabilities: null }], ["tomt objekt", { capabilities: {} }], ["begge null", caps(null, null)],
      ["strenger", caps("false", "false")], ["tall", caps(0, 0)], ["liste", { capabilities: [false, false] }], ["streng som capabilities", { capabilities: "false" }], ["begge true", caps(true, true)]
    ];
    for (const [label, over] of unknowns) {
      expect((await exec("drive.trash", P, { get_metadata: [FILE(over), FILE({ ...over, trashed: true })] }, M)).block, `trash: ${label}`).toBeNull();
      expect((await exec("drive.untrash", P, { get_metadata: [FILE({ ...over, trashed: true }), FILE(over)] }, M)).block, `untrash: ${label}`).toBeNull();
    }
  });

  it("kun den relevante retningen teller: trash blokkeres ikke av canUntrash false, og untrash ikke av canTrash false", async () => {
    const trash = await exec("drive.trash", P, { get_metadata: [FILE(caps(true, false)), FILE({ trashed: true, ...caps(true, false) })] }, M);
    expect(trash).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    const untrash = await exec("drive.untrash", P, { get_metadata: [FILE({ trashed: true, ...caps(false, true) }), FILE(caps(false, true))] }, M);
    expect(untrash).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
  });

  it("idempotente no-op-stier er uendret: trash av en fil som alt ligger i papirkurven og untrash av en fil som ikke gjør det blokkeres ikke av kapabiliteten (ville ikke endret noe)", async () => {
    const trashAgain = await exec("drive.trash", P, { get_metadata: [FILE({ trashed: true, ...caps(false, false) }), FILE({ trashed: true, ...caps(false, false) })] }, M);
    expect(trashAgain).toMatchObject({ block: null, audit: { verdict: "verified", rollback: { kind: "none" } } });
    expect(trashAgain.audit["preflight"].warnings).toEqual(["target_trashed", "already_trashed"]);
    const untrashAgain = await exec("drive.untrash", P, { get_metadata: [FILE(caps(false, false)), FILE(caps(false, false))] }, M);
    expect(untrashAgain).toMatchObject({ block: null, audit: { verdict: "verified", rollback: { kind: "none" } } });
    expect(untrashAgain.audit["preflight"].warnings).toEqual(["not_trashed"]);
  });

  it("andre Drive-adaptere påvirkes ikke av kapabilitetene (rename/move/update_content blokkeres ikke av canTrash/canUntrash false), og beviset deres får ikke nye felt", async () => {
    const both = caps(false, false);
    const rename = await exec("drive.rename", { file_id: "file-1", new_name: "Nytt.txt" }, { get_metadata: [FILE(both), FILE({ ...both, name: "Nytt.txt" })] }, M);
    expect(rename).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(Object.keys(rename.audit["before"].context).sort()).toEqual(["head_revision_id", "id", "mime_type", "modified_time"]);
    const move = await exec("drive.move", { file_id: "file-1", new_parent_folder_id: "dest-1" }, { get_metadata: [FILE(both), FILE({ id: "dest-1", mimeType: "application/vnd.google-apps.folder", parents: [] }), FILE({ ...both, parents: ["dest-1"] })] }, M);
    expect(move).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
  });

  it("explicitlyTrashed står kun i diagnostikken (context før og etter, aldri state) for trash og untrash, med boolean eller null", async () => {
    const viaParent = await exec("drive.untrash", P, { get_metadata: [FILE({ trashed: true, explicitlyTrashed: false }), FILE({ trashed: false, explicitlyTrashed: false })] }, M);
    expect(viaParent).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(viaParent.audit["before"].context).toMatchObject({ explicitly_trashed: false });
    expect(viaParent.audit["after"].context).toMatchObject({ explicitly_trashed: false });
    expect(Object.keys(viaParent.audit["before"].state).sort()).toEqual(["name", "parents", "trashed"]); // state er uendret: ingen explicitly_trashed der
    const own = await exec("drive.trash", P, { get_metadata: [FILE({ explicitlyTrashed: false }), FILE({ trashed: true, explicitlyTrashed: true })] }, M);
    expect(own.audit["before"].context).toMatchObject({ explicitly_trashed: false });
    expect(own.audit["after"].context).toMatchObject({ explicitly_trashed: true });
    // diagnostikken legger til NØYAKTIG ett felt (explicitly_trashed) til de fire som alle eksisterende-mål-adaptere har (jf. rename over): ingen kapabilitetsverdier eller andre rå leverandørfelt i beviset
    const contextKeys = ["explicitly_trashed", "head_revision_id", "id", "mime_type", "modified_time"];
    expect(Object.keys(own.audit["before"].context).sort()).toEqual(contextKeys);
    expect(Object.keys(own.audit["after"].context).sort()).toEqual(contextKeys);
    expect(Object.keys(viaParent.audit["before"].context).sort()).toEqual(contextKeys);
    expect(Object.keys(viaParent.audit["after"].context).sort()).toEqual(contextKeys);
    for (const odd of ["true", 1, null, [true]] as JsonValue[]) {
      const r = await exec("drive.trash", P, { get_metadata: [FILE({ explicitlyTrashed: odd }), FILE({ trashed: true })] }, M);
      expect(r.audit["before"].context, JSON.stringify(odd)).toMatchObject({ explicitly_trashed: null });
    }
    expect((await exec("drive.trash", P, { get_metadata: [FILE(), FILE({ trashed: true })] }, M)).audit["before"].context).toMatchObject({ explicitly_trashed: null });
  });

  it("explicitlyTrashed endrer aldri et verdikt: untrash av en fil som ligger i papirkurven bare via en forelder gir fortsatt mismatch på `trashed` (som før), og diagnostikken viser at den IKKE er eksplisitt kastet", async () => {
    const r = await exec("drive.untrash", P, { get_metadata: [FILE({ trashed: true, explicitlyTrashed: false }), FILE({ trashed: true, explicitlyTrashed: false })] }, M);
    expect(r.reason).toBe("postcondition_mismatch");
    expect(r.audit["violations"].map((v: { path: string }) => v.path)).toEqual(["trashed"]);
    expect(r.audit["after"].context).toMatchObject({ explicitly_trashed: false });
    expect(r.audit["preflight"].warnings).toEqual([]); // ingen ny advarsel eller blokk fra explicitlyTrashed
  });
});

/**
 * A-M3 (fiksrunde 1): `memory_space` er scope-feltet gatewayen binder til identiteten. Adapterne skal lese tilbake i SAMME minneplass som mutasjonen skriver i (ellers kan «bekreftet» bety en annen plass), og et rollback-trinn skal
 * kalle samme handling i samme plass. Seks familier har hver sin `readParams` (statusmaskin-fabrikken, leads, forretningspipelinen, åpne løkker, vekst-eksperiment, drift-eskalering); mønsteret er «B-M2 B05» i `wpauth2a-fix1-adapter.test.ts`
 * (der mot den ekte tjenesten for én familie), her for alle seks uten database. Utelatt felt gir uendret standard (ingen `memory_space` i noen lesing eller noe trinn: tjenesten velger plassen selv).
 */
describe("A-M3: `memory_space` følger med til lesingene (før og etter) og rollback-trinnene i alle seks adapterfamiliene", () => {
  const SPACE = "personal";
  const task = (over: Record<string, JsonValue> = {}): Resp => ({ data: { task_id: "task-1", status: "open", closed_at: null, escalation_level: 0, escalated_at: null, escalated_to_person_id: null, ...over } });
  const item = (over: Record<string, JsonValue> = {}): Resp => ({ data: { item_id: "item-1", status: "new", closed_at: null, ...over } });
  const contract = (over: Record<string, JsonValue> = {}): Resp => ({ data: { contract_id: "contract-1", status: "draft", ...over } });
  const loop = (over: Record<string, JsonValue> = {}): Resp => ({ data: { open_loop_id: "loop-1", loop_type: "stalled_opportunity", status: "open", due_at: null, resolution_outcome: null, resolution_reason: null, ...over } });
  const exp = (over: Record<string, JsonValue> = {}): Resp => ({ data: { experiment_id: "exp-1", status: "draft", result_summary: null, started_at: null, ended_at: null, ...over } });
  /** Tjenestens kvittering for de to åpne-løkke-handlingene (F-1: uten den er verdiktet `mismatch`); de øvrige familiene krever ingen kvittering. */
  const LOOP_ACK: ClassCMutation = { external_id: "loop-1", data: { open_loop_id: "loop-1" } };
  interface Case { family: string; key: string; params: Record<string, JsonValue>; script: Script; rollback: "compensating_action" | "manual"; mutation?: ClassCMutation }
  const CASES: Case[] = [
    { family: "statusmaskin-fabrikken", key: "operations.set_status", params: { tenant_id: T, task_id: "task-1", status: "in_progress" }, script: { get_task: [task(), task({ status: "in_progress" })] }, rollback: "compensating_action" },
    { family: "statusmaskin-fabrikken", key: "product.set_status", params: { tenant_id: T, item_id: "item-1", status: "in_progress" }, script: { get_item: [item({ status: "planned" }), item({ status: "in_progress" })] }, rollback: "compensating_action" },
    { family: "statusmaskin-fabrikken", key: "contract.set_status", params: { tenant_id: T, contract_id: "contract-1", status: "review" }, script: { get_contract: [contract(), contract({ status: "review" })] }, rollback: "compensating_action" },
    // A-LOW-1 (fiksrunde 2): lead-adapteren har sin egen `readParams` (class-c-adapter.ts) og var uten plasstest (mutant S05)
    { family: "leads", key: "business.update_lead_status", params: { tenant_id: T, lead_id: "lead-1", status: "converted" }, script: { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT })] }, rollback: "compensating_action" },
    { family: "forretningspipelinen", key: "business.close_lead", params: { tenant_id: T, lead_id: "lead-1", outcome: "converted" }, script: { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT })] }, rollback: "compensating_action" },
    { family: "forretningspipelinen", key: "business.close_opportunity", params: { tenant_id: T, opportunity_id: "opp-1", outcome: "won" }, script: { inspect_opportunity: [opp(), opp({ stage: "won", closed_at: AT })] }, rollback: "compensating_action" },
    { family: "forretningspipelinen", key: "business.update_opportunity_stage", params: { tenant_id: T, opportunity_id: "opp-1", stage: "proposal" }, script: { inspect_opportunity: [opp(), opp({ stage: "proposal" })] }, rollback: "compensating_action" },
    { family: "åpne løkker", key: "business.defer_open_loop", params: { tenant_id: T, open_loop_id: "loop-1", due_at: "2030-05-01T10:00:00Z" }, script: { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: "2030-05-01T10:00:00.000Z" })] }, rollback: "compensating_action", mutation: LOOP_ACK },
    { family: "åpne løkker", key: "business.resolve_open_loop", params: { tenant_id: T, open_loop_id: "loop-1", resolution_reason: "r", outcome: "acted" }, script: { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "r" })] }, rollback: "manual", mutation: LOOP_ACK },
    { family: "vekst-eksperiment", key: "growth.set_experiment_status", params: { tenant_id: T, experiment_id: "exp-1", status: "abandoned" }, script: { get_experiment: [exp(), exp({ status: "abandoned", ended_at: AT })] }, rollback: "compensating_action" },
    { family: "drift-eskalering", key: "operations.escalate_task", params: { tenant_id: T, task_id: "task-1" }, script: { get_task: [task(), task({ escalation_level: 1, escalated_at: AT })] }, rollback: "manual" }
  ];

  for (const c of CASES) {
    it(`${c.family}: ${c.key} bærer plassen i begge lesingene og i rollback-trinnene, og utelatt felt gir uendret standard`, async () => {
      const withSpace = await exec(c.key, { ...c.params, memory_space: SPACE }, c.script, c.mutation ?? NOTHING);
      expect(withSpace, "med plass").toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
      expect(withSpace.calls, "én lesing før og én etter").toHaveLength(2);
      for (const call of withSpace.calls) expect(call.parameters).toMatchObject({ tenant_id: T, memory_space: SPACE });
      const rollback = withSpace.audit["rollback"] as { kind: string; steps: Array<{ parameters: Record<string, JsonValue> }> };
      expect(rollback.kind).toBe(c.rollback);
      expect(rollback.steps, "kompenserende handling har nøyaktig ett trinn, manuell ingen").toHaveLength(c.rollback === "compensating_action" ? 1 : 0);
      for (const step of rollback.steps) expect(step.parameters).toMatchObject({ tenant_id: T, memory_space: SPACE });

      const without = await exec(c.key, c.params, c.script, c.mutation ?? NOTHING);
      expect(without, "uten plass").toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
      expect(without.calls).toHaveLength(2);
      for (const call of without.calls) expect(Object.keys(call.parameters), "ingen memory_space i lesingen").not.toContain("memory_space");
      for (const step of (without.audit["rollback"] as { steps: Array<{ parameters: Record<string, JsonValue> }> }).steps) expect(Object.keys(step.parameters), "ingen memory_space i trinnet").not.toContain("memory_space");
    });
  }

  it("tabellen dekker alle seks `readParams`-familiene (en ny familie med egen `readParams` må legges til her)", () => {
    expect(new Set(CASES.map((c) => c.family))).toEqual(new Set(["statusmaskin-fabrikken", "leads", "forretningspipelinen", "åpne løkker", "vekst-eksperiment", "drift-eskalering"]));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// F-5 (fiksrunde 1): rollback-notatene er KOMPLETTE med id-er i den lengden tjenestene faktisk lager
// ---------------------------------------------------------------------------------------------------------------------

describe("F-5: alle registrerte adaptere gir en komplett, ukuttet rollback-plan med ekte id-lengder (notatet kuttes ved 200 tegn og planen blir da `complete: false`)", () => {
  /** Sladdegrensen for en streng i bevis er 200 tegn (`class-c-pipeline.ts` `MAX_STRING`, som IKKE er hevet); notatene skal ha margin til den. */
  const NOTE_BUDGET = 190;
  const uid = (n: number): string => `3f2b8c1e-5d4a-4e6b-9a7c-${String(n).padStart(12, "0")}`; // UUID-form, 36 tegn
  // id-er i formene domenetjenestene lager (`biz-ld-`, `biz-op-`, `biz-ol-`, `biz-chg-`, `grw-ex-`, `grw-xv-`, `grw-cm-`, `ops-tk-`, `prd-it-`, `agr-ct-` + UUID): 43-44 tegn
  const LEAD = `biz-ld-${uid(1)}`;
  const OPP = `biz-op-${uid(2)}`;
  const LOOP = `biz-ol-${uid(3)}`;
  const CHANGE = `biz-chg-${uid(4)}`;
  const EXPERIMENT = `grw-ex-${uid(5)}`;
  const CAMPAIGN = `grw-cm-${uid(6)}`;
  const VARIANT = `grw-xv-${uid(7)}`;
  const TASK = `ops-tk-${uid(8)}`;
  const ITEM = `prd-it-${uid(9)}`;
  const CONTRACT = `agr-ct-${uid(10)}`;
  const RESOURCE = `people/c${"1".repeat(25)}`; // lengste ressursnavn `RESOURCE_NAME` tillater (`people/c` + 25 siffer)
  const FILE_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-aBcDe"; // 44 tegn
  const REVISION = "0B3-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-aBcDeFgHiJkLm"; // 56 tegn
  const REVISION_LONG = "r".repeat(150); // leverandørens revisjons-id har ukjent lengde: en lang en skal aldri kutte anvisningen
  const ALL_TARGETS = ["production", "preview", "development"];
  const KEY_128 = `K${"A".repeat(127)}`;
  const KEY_REAL = "NEXT_PUBLIC_SUPABASE_ANON_KEY";
  const OWN_COMMENT = "https://github.com/owner/repo/issues/7#issuecomment-9001";

  const task = (over: Record<string, JsonValue> = {}): Resp => ({ data: { task_id: TASK, status: "open", closed_at: null, escalation_level: 0, escalated_at: null, escalated_to_person_id: null, ...over } });
  const item = (over: Record<string, JsonValue> = {}): Resp => ({ data: { item_id: ITEM, status: "new", closed_at: null, ...over } });
  const contract = (over: Record<string, JsonValue> = {}): Resp => ({ data: { contract_id: CONTRACT, status: "draft", ...over } });
  const campaign = (over: Record<string, JsonValue> = {}): Resp => ({ data: { campaign_id: CAMPAIGN, status: "draft", started_at: null, ended_at: null, budget_amount_ore: null, ...over } });
  const loop = (over: Record<string, JsonValue> = {}): Resp => ({ data: { open_loop_id: LOOP, loop_type: "stalled_opportunity", status: "open", due_at: null, resolution_outcome: null, resolution_reason: null, ...over } });
  const experiment = (over: Record<string, JsonValue> = {}): Resp => ({ data: { experiment_id: EXPERIMENT, status: "draft", result_summary: null, started_at: null, ended_at: null, ...over } });
  const report = (status: string, outcomes: JsonValue[] = []): Resp => ({
    data: { experiment: { experiment_id: EXPERIMENT, status }, plan: { primary_metric: "ctr", metric_direction: "higher" }, variants: [{ variant_id: VARIANT }, { variant_id: `grw-xv-${uid(8)}` }], evaluation: null, evaluation_digest: "d", recent_outcomes: outcomes }
  });
  const file = (over: Record<string, JsonValue> = {}): Resp => ({ data: { id: FILE_ID, name: "Rapport.txt", mimeType: "text/plain", trashed: false, parents: ["p1"], headRevisionId: REVISION, modifiedTime: AT, ...over } });
  const folder = (id: string, over: Record<string, JsonValue> = {}): Resp => ({ data: { id, name: "Mappe", mimeType: "application/vnd.google-apps.folder", trashed: false, parents: [], headRevisionId: null, modifiedTime: AT, ...over } });
  const contactRow = (over: Record<string, JsonValue> = {}): Resp => ({ data: { contact: { resource_name: RESOURCE, etag: "etag-1", display_name: "Syntetisk Person", emails: ["syntetisk.person@example.test"], phones: [], organization: null, ...over } } });
  const envRow = (key: string, over: Record<string, JsonValue> = {}): JsonValue => ({ id: `id-${key}`, key, type: "sensitive", visibility: null, target: ALL_TARGETS, updated_at: AT, ...over }); // M1: `sensitive` (write-only) er standardtypen
  const envs = (...rows: JsonValue[]): Resp => ({ data: { envs: rows } });
  const OTHERS = [envRow("OTHER_ONE"), envRow("OTHER_TWO")];
  const pr = (): Resp => ({ data: { number: 123, title: "Endring", state: "open", draft: false, head_ref: "feature/x", head_sha: "s1", base_ref: "main", html_url: "https://github.com/owner/repo/pull/123", merged: false } });

  interface Row { key: string; label: string; params: Record<string, JsonValue>; script: Script; mutation?: ClassCMutation; kind: "compensating_action" | "manual" | "none"; contains?: string }
  const ROWS: Row[] = [
    { key: "business.update_lead_status", label: "tilbake til forrige status", params: { tenant_id: T, lead_id: LEAD, status: "converted" }, script: { inspect_lead: [lead({ lead_id: LEAD }), lead({ lead_id: LEAD, status: "converted", closed_at: AT })] }, kind: "compensating_action" },
    { key: "business.close_lead", label: "tilbake til forrige status", params: { tenant_id: T, lead_id: LEAD, outcome: "converted" }, script: { inspect_lead: [lead({ lead_id: LEAD }), lead({ lead_id: LEAD, status: "converted", closed_at: AT })] }, kind: "compensating_action" },
    {
      key: "business.close_opportunity", label: "lengste notat: verdi satt på en mulighet uten verdi (trinn 2)", params: { tenant_id: T, opportunity_id: OPP, outcome: "won", final_value_ore: 250000 },
      script: { inspect_opportunity: [opp({ opportunity_id: OPP, stage: "negotiation", value_ore: null }), opp({ opportunity_id: OPP, stage: "won", closed_at: AT, value_ore: 250000 })] }, kind: "compensating_action", contains: "Trinn 2"
    },
    {
      key: "business.update_opportunity_stage", label: "verdi satt på en mulighet uten verdi (trinn 2)", params: { tenant_id: T, opportunity_id: OPP, stage: "proposal", value_ore: 5 },
      script: { inspect_opportunity: [opp({ opportunity_id: OPP, stage: "new", value_ore: null }), opp({ opportunity_id: OPP, stage: "proposal", value_ore: 5 })] }, kind: "compensating_action", contains: "trinn 2"
    },
    {
      key: "business.delete_lead", label: "endrings-id i notatet (44 tegn)", params: { tenant_id: T, lead_id: LEAD }, script: { inspect_lead: [lead({ lead_id: LEAD }), gone] },
      mutation: { external_id: LEAD, data: { deleted: true, entity_id: LEAD, change_id: CHANGE } }, kind: "manual", contains: CHANGE
    },
    {
      key: "business.delete_opportunity", label: "endrings-id i notatet (44 tegn)", params: { tenant_id: T, opportunity_id: OPP }, script: { inspect_opportunity: [opp({ opportunity_id: OPP }), gone] },
      mutation: { external_id: OPP, data: { deleted: true, entity_id: OPP, change_id: CHANGE } }, kind: "manual", contains: CHANGE
    },
    {
      key: "business.resolve_open_loop", label: "ikke reverserbar (statisk notat, lå på 194 tegn)", params: { tenant_id: T, open_loop_id: LOOP, resolution_reason: "r", outcome: "acted" },
      script: { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: "r" })] }, mutation: { external_id: LOOP, data: { open_loop_id: LOOP } }, kind: "manual"
    },
    {
      key: "business.defer_open_loop", label: "tilbake til forrige frist", params: { tenant_id: T, open_loop_id: LOOP, due_at: "2030-05-01T10:00:00Z" },
      script: { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: "2030-05-01T10:00:00.000Z" })] }, mutation: { external_id: LOOP, data: { open_loop_id: LOOP } }, kind: "compensating_action"
    },
    { key: "operations.set_status", label: "tilbake til forrige status", params: { tenant_id: T, task_id: TASK, status: "in_progress" }, script: { get_task: [task(), task({ status: "in_progress" })] }, kind: "compensating_action" },
    {
      key: "operations.set_status", label: "ulovlig tilbakeovergang (manuell prosedyre med lovlige overganger)", params: { tenant_id: T, task_id: TASK, status: "done" },
      script: { get_task: [task({ status: "in_progress" }), task({ status: "done", closed_at: AT })] }, kind: "manual", contains: "administrativ korreksjon"
    },
    {
      key: "operations.escalate_task", label: "oppgave-id og nivå i notatet", params: { tenant_id: T, task_id: TASK }, script: { get_task: [task({ escalation_level: 12 }), task({ escalation_level: 13, escalated_at: AT })] },
      kind: "manual", contains: TASK
    },
    { key: "product.set_status", label: "tilbake til forrige status", params: { tenant_id: T, item_id: ITEM, status: "in_progress" }, script: { get_item: [item({ status: "planned" }), item({ status: "in_progress" })] }, kind: "compensating_action" },
    { key: "contract.set_status", label: "tilbake til forrige status", params: { tenant_id: T, contract_id: CONTRACT, status: "review" }, script: { get_contract: [contract(), contract({ status: "review" })] }, kind: "compensating_action" },
    { key: "growth.set_campaign_status", label: "ulovlig tilbakeovergang (manuell prosedyre med lovlige overganger)", params: { tenant_id: T, campaign_id: CAMPAIGN, status: "ended" }, script: { get_campaign: [campaign({ status: "active" }), campaign({ status: "ended", ended_at: AT })] }, kind: "manual", contains: "administrativ korreksjon" },
    {
      key: "growth.set_experiment_status", label: "tilbake til forrige status", params: { tenant_id: T, experiment_id: EXPERIMENT, status: "abandoned" },
      script: { get_experiment: [experiment(), experiment({ status: "abandoned", ended_at: AT })] }, kind: "compensating_action"
    },
    {
      key: "growth.set_experiment_status", label: "lengste notat: ulovlig tilbakeovergang + overskrevet resultatoppsummering", params: { tenant_id: T, experiment_id: EXPERIMENT, status: "running", result_summary: "oppsummering" },
      script: { get_experiment: [experiment(), experiment({ status: "running", started_at: AT, result_summary: "oppsummering" })] }, kind: "manual", contains: "Forrige resultatoppsummering"
    },
    {
      key: "growth.conclude_experiment", label: "utfallsraden blir stående (notatet var 306 tegn)", params: { experiment_id: EXPERIMENT, decided_by: "owner", verdict: "winner", winner_variant_id: VARIANT },
      script: { get_experiment_report: [report("running"), report("concluded", [{ outcome_id: `grw-xo-${uid(9)}`, verdict: "winner", winner_variant_id: VARIANT, decided_by: "owner" }])] },
      mutation: { external_id: `grw-xo-${uid(9)}`, data: { outcome: { outcome_id: `grw-xo-${uid(9)}`, verdict: "winner" }, replayed: false, experiment_status: "concluded" } }, kind: "manual", contains: "Utfallsraden er append-only"
    },
    { key: "drive.create_file", label: "legg i papirkurven", params: { name: "Rapport.txt", content: "x", parent_folder_id: "p1" }, script: { get_metadata: [folder("p1"), file({ parents: ["p1"] })] }, mutation: { external_id: FILE_ID, data: null }, kind: "compensating_action" },
    { key: "drive.create_folder", label: "legg i papirkurven", params: { name: "Mappe", parent_folder_id: "p1" }, script: { get_metadata: [folder("p1"), folder(FILE_ID, { name: "Mappe", parents: ["p1"] })] }, mutation: { external_id: FILE_ID, data: null }, kind: "compensating_action" },
    {
      key: "drive.update_content", label: "revisjons-id (56 tegn) i notatet", params: { file_id: FILE_ID, content: "x" }, script: { get_metadata: [file(), file({ headRevisionId: `${REVISION}2` })] },
      mutation: { external_id: FILE_ID, data: { head_revision_id: `${REVISION}2` } }, kind: "manual", contains: REVISION
    },
    {
      key: "drive.update_content", label: "revisjons-id på 150 tegn utelates fra notatet (anvisningen står uavkortet)", params: { file_id: FILE_ID, content: "x" },
      script: { get_metadata: [file({ headRevisionId: REVISION_LONG }), file({ headRevisionId: `${REVISION_LONG}2` })] }, mutation: { external_id: FILE_ID, data: { head_revision_id: `${REVISION_LONG}2` } }, kind: "manual", contains: "det finnes ingen registrert Jarvis-handling"
    },
    { key: "drive.rename", label: "forrige navn kan ikke gjenopprettes automatisk", params: { file_id: FILE_ID, new_name: "Nytt navn.txt" }, script: { get_metadata: [file({ name: "Gammelt navn.txt" }), file({ name: "Nytt navn.txt" })] }, mutation: { external_id: FILE_ID, data: null }, kind: "manual" },
    { key: "drive.move", label: "flytt tilbake", params: { file_id: FILE_ID, new_parent_folder_id: "dest-1" }, script: { get_metadata: [file({ parents: ["p1"] }), folder("dest-1"), file({ parents: ["dest-1"] })] }, mutation: { external_id: FILE_ID, data: null }, kind: "compensating_action" },
    { key: "drive.trash", label: "gjenopprett fra papirkurven", params: { file_id: FILE_ID }, script: { get_metadata: [file({ trashed: false }), file({ trashed: true })] }, mutation: { external_id: FILE_ID, data: null }, kind: "compensating_action" },
    { key: "drive.untrash", label: "legg tilbake i papirkurven", params: { file_id: FILE_ID }, script: { get_metadata: [file({ trashed: true }), file({ trashed: false })] }, mutation: { external_id: FILE_ID, data: null }, kind: "compensating_action" },
    {
      key: "github.create_pr", label: "lukk PR-en", params: { repo: "owner/repo", branch: "feature/x", base: "main", title: "Endring" },
      script: { get_branch: [{ data: { sha: "head-sha" } }, { data: { sha: "base-sha" } }], list_pull_requests: [{ data: { pull_requests: [] } }], get_pull_request: [pr()] }, mutation: { external_id: "123", data: { created: true } }, kind: "compensating_action"
    },
    {
      key: "github.comment_on_issue", label: "egen lenke i notatet", params: { repo: "owner/repo", issue_number: "7", body: "Hei" },
      script: { get_issue_comment: [{ data: { id: "9001", issue_number: "7", html_url: OWN_COMMENT, body_fingerprint: fp("Hei") }, external_id: "9001" }] }, mutation: { external_id: "9001", data: { id: "9001", html_url: OWN_COMMENT } }, kind: "manual", contains: OWN_COMMENT
    },
    {
      key: "vercel.upsert_env", label: "nøkkelen fantes: ekte nøkkelnavn tas med", params: { project: "prj_synthetic", key: KEY_REAL, value: "v" },
      script: { list_env: [envs(envRow(KEY_REAL), ...OTHERS), envs(envRow(KEY_REAL, { updated_at: "2026-01-02T00:00:00.000Z" }), ...OTHERS)] }, kind: "manual", contains: KEY_REAL
    },
    {
      key: "vercel.upsert_env", label: "nøkkelen fantes: 128 tegn langt navn utelates fra notatet (anvisningen står uavkortet)", params: { project: "prj_synthetic", key: KEY_128, value: "v" },
      script: { list_env: [envs(envRow(KEY_128), ...OTHERS), envs(envRow(KEY_128, { updated_at: "2026-01-02T00:00:00.000Z" }), ...OTHERS)] }, kind: "manual", contains: "vercel.upsert_env"
    },
    { key: "vercel.upsert_env", label: "nøkkelen fantes ikke: ekte nøkkelnavn tas med", params: { project: "prj_synthetic", key: KEY_REAL, value: "v" }, script: { list_env: [envs(...OTHERS), envs(envRow(KEY_REAL), ...OTHERS)] }, kind: "manual", contains: KEY_REAL },
    {
      key: "vercel.upsert_env", label: "nøkkelen fantes ikke: 128 tegn langt navn utelates fra notatet (DEFERRED står uavkortet)", params: { project: "prj_synthetic", key: KEY_128, value: "v" },
      script: { list_env: [envs(...OTHERS), envs(envRow(KEY_128), ...OTHERS)] }, kind: "manual", contains: "DEFERRED"
    },
    { key: "comms.contacts_create", label: "slett den opprettede kontakten", params: { given_name: "Syntetisk", emails: ["syntetisk.person@example.test"] }, script: { contacts_get: [contactRow()] }, mutation: { external_id: RESOURCE, data: null }, kind: "compensating_action" },
    {
      key: "comms.contacts_update", label: "notatet var 244 tegn (anvisningen først)", params: { resource_name: RESOURCE, etag: "etag-1", organization: "Ny Org AS" },
      script: { contacts_get: [contactRow(), contactRow({ etag: "etag-2", organization: "Ny Org AS" })] }, mutation: { external_id: RESOURCE, data: null }, kind: "manual", contains: "Rett kontakten tilbake"
    },
    {
      key: "comms.edit_message", label: "originalteksten er ikke lagret", params: { request_id: "req-edit-0001", channel: "slack", account_ref: "acct-1", recipient: "C0SYNTH01", target_message_id: "1700000000.000100", text: "ny tekst" },
      script: { check_message_target: [{ data: { exists: true, allowed: true, denial_codes: [] } }, { data: { exists: true, allowed: true, denial_codes: [] } }] },
      mutation: { external_id: "1700000000.000100", data: { log_id: "log-1", status: "sent", channel: "slack", kind: "edit", content_sha256: "a".repeat(64), ai_disclosure_applied: false } }, kind: "manual"
    }
  ];

  for (const row of ROWS) {
    it(`${row.key}: ${row.label}`, async () => {
      const r = await exec(row.key, row.params, row.script, row.mutation ?? NOTHING);
      expect(r.block, "kallet slippes gjennom").toBeNull();
      expect(r.audit["verdict"], "scenarioet er gyldig (etterkontrollen kjørte og bekreftet)").toBe("verified");
      const rollback = r.audit["rollback"] as { kind: string; complete: boolean; invalid: string | null; note: string };
      expect(rollback.kind).toBe(row.kind);
      expect(rollback.invalid).toBeNull();
      expect(rollback.complete, "planen er komplett: ingen streng ble kuttet ved 200 tegn eller sladdet").toBe(true);
      expect(rollback.note.length, "notatet har margin til sladdegrensen").toBeLessThanOrEqual(NOTE_BUDGET);
      if (row.contains !== undefined) expect(rollback.note).toContain(row.contains);
    });
  }

  it("tabellen dekker ALLE registrerte adaptere (en ny adapter uten rad her feiler testen)", () => {
    expect([...new Set(ROWS.map((r) => r.key))].sort()).toEqual(ALL.map((a) => a.key).sort());
  });

  it("id-ene i tabellen har den lengden tjenestene faktisk lager (43-44 tegn): en kortere id ville skjult at et notat er for langt", () => {
    for (const id of [LEAD, OPP, LOOP, EXPERIMENT, CAMPAIGN, VARIANT, TASK, ITEM, CONTRACT]) expect(id.length, id).toBe(43);
    expect(CHANGE).toHaveLength(44);
    expect(RESOURCE.length).toBe(33);
  });

  it("F-7: ingen rad i tabellen har `title_sha256_12` eller tittelavtrykket fra lesehandlingen i beviset (fiksturene lead()/opp() bærer feltet som INNDATA)", async () => {
    for (const row of ROWS) {
      const evidence = JSON.stringify((await exec(row.key, row.params, row.script, row.mutation ?? NOTHING)).audit);
      expect(evidence, `${row.key}: ${row.label}`).not.toContain("title_sha256_12");
      expect(evidence, `${row.key}: ${row.label}`).not.toContain("0123456789ab");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// WP-AUTH2b fiksrunde 1, F-7: usaltede avtrykk av fritekst utenfor kommunikasjon (business: tittel, Drive: filnavn)
// ---------------------------------------------------------------------------------------------------------------------

describe("F-7: tittelavtrykket fra lesehandlingen står aldri i beviset (business), og Drive-filnavn er nøklede avtrykk, aldri usaltet SHA-256", () => {
  /** `title_sha256_12` i lead()/opp()-fiksturene er det USALTEDE SHA-256-avtrykket av tittelen som `inspect_lead`/`inspect_opportunity` gir (tjenesten lager det); det skal ikke kopieres inn i det uslettelige beviset. */
  const TITLE_FP = "0123456789ab";
  /** Etter en sletting er roten borte: `context` er tjenestens egen kvittering (endrings-id, gjentakelse, detachede/fjernede rader), aldri en tittel. */
  const DELETED = ["change_id", "replayed", "detached", "removed"];
  const BUSINESS: Array<[string, Record<string, JsonValue>, Script, ClassCMutation, string, string[]]> = [
    ["business.update_lead_status", { tenant_id: T, lead_id: "lead-1", status: "converted" }, { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT })] }, NOTHING, "lead_id", ["lead_id"]],
    ["business.close_lead", { tenant_id: T, lead_id: "lead-1", outcome: "converted" }, { inspect_lead: [lead(), lead({ status: "converted", closed_at: AT })] }, NOTHING, "lead_id", ["lead_id"]],
    ["business.close_opportunity", { tenant_id: T, opportunity_id: "opp-1", outcome: "won" }, { inspect_opportunity: [opp({ stage: "negotiation" }), opp({ stage: "won", closed_at: AT })] }, NOTHING, "opportunity_id", ["opportunity_id"]],
    ["business.update_opportunity_stage", { tenant_id: T, opportunity_id: "opp-1", stage: "proposal" }, { inspect_opportunity: [opp(), opp({ stage: "proposal" })] }, NOTHING, "opportunity_id", ["opportunity_id"]],
    ["business.delete_lead", { tenant_id: T, lead_id: "lead-1" }, { inspect_lead: [lead(), gone] }, { external_id: "lead-1", data: { deleted: true, entity_id: "lead-1", change_id: "biz-chg-1" } }, "lead_id", DELETED],
    ["business.delete_opportunity", { tenant_id: T, opportunity_id: "opp-1" }, { inspect_opportunity: [opp(), gone] }, { external_id: "opp-1", data: { deleted: true, entity_id: "opp-1", change_id: "biz-chg-1" } }, "opportunity_id", DELETED]
  ];

  for (const [key, params, script, mutation, idKey, afterKeys] of BUSINESS) {
    it(`${key}: \`context\` har kun id-en (før; etter: id-en, eller kvitteringen ved sletting), og verken feltet \`title_sha256_12\` eller verdien står noe sted i beviset`, async () => {
      const r = await exec(key, params, script, mutation);
      expect(r.audit["verdict"], "scenarioet er gyldig (etterkontrollen kjørte og bekreftet)").toBe("verified");
      expect(Object.keys(r.audit["before"].context)).toEqual([idKey]);
      expect(Object.keys(r.audit["after"].context)).toEqual(afterKeys);
      const evidence = JSON.stringify(r.audit);
      expect(evidence).not.toContain("title_sha256_12");
      expect(evidence).not.toContain(TITLE_FP);
    });
  }

  const NAME_A = "Kontrakt Syntetisk Person.pdf";
  const NAME_B = "Faktura Eksempel AS 2026.xlsx";
  const driveFile = (over: Record<string, JsonValue> = {}): Resp => ({ data: { id: "file-1", name: NAME_A, mimeType: "application/pdf", trashed: false, parents: ["p1"], headRevisionId: "rev-1", modifiedTime: AT, ...over } });
  const rootFolder = (): Resp => ({ data: { id: "p1", name: "Rot", mimeType: "application/vnd.google-apps.folder", trashed: false, parents: [], headRevisionId: null, modifiedTime: AT } });
  const DONE: ClassCMutation = { external_id: "file-1", data: null };
  /** En angripers kandidatliste: SHA-256 (første 12 hex) av navnet slik det er, med små bokstaver og uten omkringliggende mellomrom. */
  const guesses = (name: string): string[] => [name, name.toLowerCase(), name.trim()].map(unsaltedSha256);

  it("drive.rename: begge filnavnene står som nøklet avtrykk (kun `hmac_12`, forskjellige), uten `sha256_12`/`length`, og INGEN kandidat-hash av navnene finnes i beviset; notatet har ingen avtrykk", async () => {
    const r = await exec("drive.rename", { file_id: "file-1", new_name: NAME_B }, { get_metadata: [driveFile(), driveFile({ name: NAME_B })] }, DONE);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    const before = r.audit["before"].state.name as { hmac_12: string };
    const after = r.audit["after"].state.name as { hmac_12: string };
    expect(before).toEqual(KEYED);
    expect(after).toEqual(KEYED);
    expect(Object.keys(before)).toEqual(["hmac_12"]);
    expect(Object.keys(after)).toEqual(["hmac_12"]);
    expect(before.hmac_12).not.toBe(after.hmac_12);
    const note = r.audit["rollback"].note as string;
    expect(note).toContain("Drive-aktiviteten");
    for (const hex of [before.hmac_12, after.hmac_12]) expect(note).not.toContain(hex);
    const evidence = JSON.stringify(r.audit);
    expect(evidence).not.toContain("sha256_12");
    for (const name of [NAME_A, NAME_B]) {
      expect(evidence).not.toContain(name);
      for (const guess of guesses(name)) expect(evidence, `usaltet avtrykk av ${name}`).not.toContain(guess);
    }
  });

  it("drive.create_file, drive.trash og drive.untrash: samme form (nøklet, ingen kandidat-hash), og avtrykkene er like innen kjøringen for et uendret navn", async () => {
    const created = await exec("drive.create_file", { name: NAME_B, content: "x", parent_folder_id: "p1" }, { get_metadata: [rootFolder(), driveFile({ id: "file-9", name: NAME_B })] }, { external_id: "file-9", data: null });
    expect(created).toMatchObject({ block: null, reason: null, audit: { verdict: "verified" } });
    expect(created.audit["after"].state.file.name).toEqual(KEYED);
    const trashed = await exec("drive.trash", { file_id: "file-1" }, { get_metadata: [driveFile(), driveFile({ trashed: true })] }, DONE);
    const untrashed = await exec("drive.untrash", { file_id: "file-1" }, { get_metadata: [driveFile({ trashed: true }), driveFile()] }, DONE);
    for (const r of [trashed, untrashed]) {
      expect(r.audit["verdict"]).toBe("verified");
      expect(r.audit["before"].state.name).toEqual(KEYED);
      expect(r.audit["after"].state.name).toEqual(r.audit["before"].state.name);
    }
    for (const r of [created, trashed, untrashed]) {
      const evidence = JSON.stringify(r.audit);
      expect(evidence).not.toContain("sha256_12");
      for (const name of [NAME_A, NAME_B]) for (const guess of guesses(name)) expect(evidence).not.toContain(guess);
    }
  });

  it("et navn som leverandøren endrer, eller et opprettet navn som ikke stemmer, er fortsatt brudd (sammenligningen på nøklede avtrykk er like streng som før)", async () => {
    const changed = await exec("drive.trash", { file_id: "file-1" }, { get_metadata: [driveFile(), driveFile({ trashed: true, name: NAME_B })] }, DONE);
    expect(changed.reason).toBe("postcondition_mismatch");
    expect(changed.audit["violations"].map((v: { path: string }) => v.path)).toEqual(["name"]);
    const wrongName = await exec("drive.create_file", { name: NAME_B, content: "x", parent_folder_id: "p1" }, { get_metadata: [rootFolder(), driveFile({ id: "file-9", name: NAME_A })] }, { external_id: "file-9", data: null });
    expect(wrongName.reason).toBe("postcondition_mismatch");
    const notRenamed = await exec("drive.rename", { file_id: "file-1", new_name: NAME_B }, { get_metadata: [driveFile(), driveFile()] }, DONE);
    expect(notRenamed.reason).toBe("postcondition_mismatch");
  });

  it("drive.rename til samme navn: rollback `none` (sammenligningen av før-avtrykket og ønsket navn skjer på nøklede avtrykk i samme kjøring)", async () => {
    const same = await exec("drive.rename", { file_id: "file-1", new_name: NAME_A }, { get_metadata: [driveFile(), driveFile()] }, DONE);
    expect(same.audit["verdict"]).toBe("verified");
    expect(same.audit["rollback"]).toMatchObject({ kind: "none" });
  });
});
