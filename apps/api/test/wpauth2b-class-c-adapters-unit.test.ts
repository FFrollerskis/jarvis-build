import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { agreementsClassCAdapters } from "@jarvis/agreements";
import { businessClassCAdapters } from "@jarvis/business";
import { commsClassCAdapters } from "@jarvis/comms";
import { growthClassCAdapters } from "@jarvis/growth";
import { operationsClassCAdapters } from "@jarvis/operations";
import { productClassCAdapters } from "@jarvis/product";
import { classCTextFingerprint, createClassCPipeline, defaultClassCAdapters, type ClassCAdapter, type ClassCMutation, type ClassCReadFn } from "@jarvis/tool-gateway";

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
});

describe("business.delete_lead / delete_opportunity: «borte» uten endring av adapter-grensesnittet", () => {
  const P = { tenant_id: T, lead_id: "lead-1" };
  const ACK: ClassCMutation = { external_id: "lead-1", data: { deleted: true, entity_id: "lead-1", change_id: "chg-1" } };

  it("data:null fra inspect (raden finnes ikke) + tjenestens bekreftelse = verifisert; før-snapshotet har radens tilstand, etter-snapshotet har roten null", async () => {
    const r = await exec("business.delete_lead", P, { inspect_lead: [lead(), gone] }, ACK);
    expect(r).toMatchObject({ block: null, reason: null, audit: { verdict: "verified", violations: [] } });
    expect(r.audit["before"]).toMatchObject({ state: { lead: { status: "new", closed: false } } });
    expect(r.audit["after"]).toMatchObject({ state: { lead: null, delete_acknowledged: true } });
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual", steps: [], complete: true });
    expect(r.audit["rollback"].note).toContain("chg-1");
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

  it("validate: begrunnelse kreves for resolve, kjent utfall, og due_at kreves for defer", () => {
    const resolve = adapterOf("business.resolve_open_loop");
    expect(resolve.validate(RES)).toBeNull();
    expect(resolve.validate({ ...RES, resolution_reason: "" })).toBe("resolution_reason_missing");
    expect(resolve.validate({ ...RES, outcome: "ignored" })).toBe("outcome_unknown");
    expect(resolve.validate({ tenant_id: T, open_loop_id: "l", resolution_reason: "r" })).toBeNull();
    expect(adapterOf("business.defer_open_loop").validate({ tenant_id: T, open_loop_id: "l" })).toBe("due_at_missing");
  });

  it("resolve: løst med oppgitt utfall og grunn-flagg, fristen uendret; teksten er aldri i bevis; rollback manuell", async () => {
    const r = await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "acted", resolution_reason: SECRETISH, resolved_at: AT })] }, NOTHING);
    expect(r.audit["verdict"]).toBe("verified");
    expect(JSON.stringify(r.audit)).not.toContain(SECRETISH);
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual" });
    expect((await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop({ status: "resolved", resolution_outcome: "dismissed", resolution_reason: "x" })] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.resolve_open_loop", RES, { read_open_loop: [loop(), loop()] }, NOTHING)).reason).toBe("postcondition_mismatch");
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
    const r = await exec("business.defer_open_loop", { ...DEF, due_at: "2030-05-01T12:00:00+02:00" }, { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: new Date("2030-05-01T10:00:00Z").toISOString() })] }, NOTHING);
    expect(r.audit["verdict"]).toBe("verified");
    expect(r.audit["rollback"]).toMatchObject({ kind: "compensating_action", steps: [{ action: "defer_open_loop", parameters: { tenant_id: T, open_loop_id: "loop-1", due_at: "2030-01-01T00:00:00.000Z" } }] });
    expect((await exec("business.defer_open_loop", DEF, { read_open_loop: [loop({ due_at: "2030-01-01T00:00:00.000Z" }), loop({ due_at: "2030-06-01T00:00:00.000Z" })] }, NOTHING)).reason).toBe("postcondition_mismatch");
    expect((await exec("business.defer_open_loop", DEF, { read_open_loop: [loop(), loop({ due_at: "2030-05-01T10:00:00.000Z", status: "resolved" })] }, NOTHING)).reason).toBe("postcondition_mismatch");
  });

  it("defer uten tidssone: eksakt øyeblikk kan ikke påstås (advarsel), kun at fristen er satt; uten tidligere frist er rollback manuell", async () => {
    const r = await exec("business.defer_open_loop", { ...DEF, due_at: "2030-05-01" }, { read_open_loop: [loop(), loop({ due_at: "2030-05-01T00:00:00.000Z" })] }, NOTHING);
    expect(r.audit["preflight"]).toMatchObject({ warnings: ["due_at_without_timezone_not_exact"] });
    expect(r.audit["verdict"]).toBe("verified");
    expect(r.audit["rollback"]).toMatchObject({ kind: "manual" });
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

  it("preflight: oppgaven finnes; ukjent nivå (ikke et tall) kan ikke økes og gir unverified, ikke en falsk bekreftelse", async () => {
    expect((await exec("operations.escalate_task", P, { get_task: [gone] }, NOTHING)).block).toBe("class_c_preflight_invalid:task_not_found");
    const odd = await exec("operations.escalate_task", P, { get_task: [esc({ escalation_level: "x" }), esc({ escalation_level: 1, escalated_at: AT })] }, NOTHING);
    expect(odd.audit["verdict"]).not.toBe("verified");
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
  });

  it("conclude: dommene gir riktig sluttstatus (abandoned→abandoned, inconclusive→uendret, regelavgjort uten dom→tjenestens egen status) og regelavgjort vinner er tolerert", async () => {
    const abandoned = await exec("growth.conclude_experiment", { experiment_id: "exp-1", decided_by: "owner", verdict: "abandoned" }, { get_experiment_report: [report("running"), report("abandoned", [outcome({ verdict: "abandoned", winner_variant_id: null })])] }, { external_id: "out-1", data: { experiment_status: "abandoned" } });
    expect(abandoned.audit["verdict"]).toBe("verified");
    const inconclusive = await exec("growth.conclude_experiment", { experiment_id: "exp-1", decided_by: "owner", verdict: "inconclusive" }, { get_experiment_report: [report("running"), report("running", [outcome({ verdict: "inconclusive", winner_variant_id: null })])] }, { external_id: "out-1", data: { experiment_status: "running" } });
    expect(inconclusive.audit["verdict"]).toBe("verified");
    const byRule = await exec("growth.conclude_experiment", { experiment_id: "exp-1", decided_by: "rule" }, { get_experiment_report: [report("running"), report("concluded", [outcome({ decided_by: "rule", verdict: "winner", winner_variant_id: "var-2" })])] }, { external_id: "out-1", data: { outcome: { verdict: "winner" }, experiment_status: "concluded" } });
    expect(byRule.audit["verdict"]).toBe("verified");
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
    expect(r.audit["after"]).toMatchObject({ state: { file: { name: fp("Prosjektmappe") } } });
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
    expect(r.audit["after"].state.contact.emails).toEqual(fp(EMAIL));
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

  it("preflight: meldingen må finnes (message_not_found), ulesbar mål blokkerer; et policyavslag er KUN en advarsel (trakten er autoriteten)", async () => {
    expect((await exec("comms.edit_message", P, { check_message_target: [gone] }, SENT)).block).toBe("class_c_preflight_invalid:message_not_found");
    expect((await exec("comms.edit_message", P, { check_message_target: [timeout] }, SENT)).block).toBe("class_c_preflight_failed:target:timeout");
    const denied = await exec("comms.edit_message", P, { check_message_target: [target({ allowed: false, denial_codes: ["quiet_hours", "no_consent"] }), target()] }, SENT);
    expect(denied.block).toBeNull();
    expect(denied.audit["preflight"].warnings).toEqual(["policy_would_deny:quiet_hours.no_consent"]);
  });
});
