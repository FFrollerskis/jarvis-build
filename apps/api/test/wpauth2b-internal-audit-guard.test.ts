import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assessClassCCoverage, CLASS_C_COVERAGE, type ClassCCoverageEntry } from "@jarvis/tool-gateway";
import { createClassCWiring } from "../src/class-c-wiring.ts";
import { caseCalls, fileCalls, methodCalls, proveAuditInSameTransaction } from "./support/audit-proof-ast.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";

/**
 * WP-AUTH2b (punkt 3, `internal_registration`): VAKT for den nye statusen `internal_audited`. En handling kan kun stå der når tjenesten som utfører den SKRIVER REVISJONSRADEN I SAMME TRANSAKSJON som endringen, bevist mot den faktiske
 * koden med TypeScript-AST (`support/audit-proof-ast.ts`). Vakten er selv testet (A: syntetiske kilder som MÅ feile), bevisene holder mot koden (B), handlinger som IKKE kan bevises står fortsatt som utsatt og begrunnelsen om
 * «ingen revisjon» er selv vaktet (C), A-I2-beslutningene for kontrolleffekt-handlinger er pinnet (D), og tabellvakten feller en `internal_audited` uten bevis (E). Ren filtest (ingen database).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (relative: string): string => readFileSync(join(ROOT, relative), "utf8");

const HEAD = `import { writeAudit } from "@jarvis/core";\nimport { withMemoryTransaction } from "@jarvis/memory";\n`;
const klass = (body: string, head = HEAD): string => `${head}export class Svc {\n${body}\n}\n`;
const TARGET = { scope: "Svc", method: "m" } as const;

describe("A: AST-beviset feller det det skal felle (og godtar det det skal godta)", () => {
  it("godtar direkte revisjon, revisjon via en hjelper som bruker klienten, og fabrikk med objektmetode og withTenantTransaction", () => {
    const direct = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("x"); await writeAudit(client, { tenant_id: t }, { type: "x" }); return 1; }); }`);
    expect(proveAuditInSameTransaction(direct, TARGET)).toMatchObject({ ok: true, code: "audit_in_same_transaction" });
    const helper = klass(`private async audit(client: unknown, t: string) { await writeAudit(client, { tenant_id: t }, { type: "x" }); }
      async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (c) => { await c.query("x"); await this.audit(c, t); return 1; }); }`);
    expect(proveAuditInSameTransaction(helper, TARGET)).toMatchObject({ ok: true });
    const factory = `import { withTenantTransaction, writeAudit } from "@jarvis/core";\nexport function make(pool: unknown) { return { async record(t: string) { return await withTenantTransaction<number>(pool, t, async (client) => { await writeAudit(client, {}, {}); return 1; }); } }; }\n`;
    expect(proveAuditInSameTransaction(factory, { scope: "make", method: "record" })).toMatchObject({ ok: true });
  });

  it("feller: revisjon ETTER transaksjonen, mot en annen tilkobling, uten await, uten revisjon, og i en annen metode", () => {
    const after = klass(`async m(t: string) { const r = await withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("x"); return 1; }); await writeAudit(this.pool, { tenant_id: t }, { type: "x" }); return r; }`);
    const otherClient = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("x"); await writeAudit(this.pool, { tenant_id: t }, { type: "x" }); return 1; }); }`);
    const notAwaited = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("x"); writeAudit(client, { tenant_id: t }, { type: "x" }); return 1; }); }`);
    const none = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("x"); return 1; }); }`);
    const otherMethod = klass(`async other(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await writeAudit(client, {}, {}); return 1; }); }
      async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => client.query("x")); }`);
    for (const [name, source] of Object.entries({ after, otherClient, notAwaited, none, otherMethod })) {
      expect(proveAuditInSameTransaction(source, TARGET), name).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    }
  });

  it("feller: hjelper som ikke bruker sin egen klient, en annen funksjon enn writeAudit, en transaksjonsfunksjon som ikke er en inline funksjon, og en funksjon som ikke er en transaksjonshjelper", () => {
    const helperIgnoresClient = klass(`private async audit(client: unknown, t: string) { await writeAudit(this.pool, { tenant_id: t }, { type: "x" }); }
      async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (c) => { await this.audit(c, t); return 1; }); }`);
    const wrongCallee = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await somethingElse(client, {}, {}); return 1; }); }`);
    const handlerByName = klass(`async m(t: string) { const handler = async (client: unknown) => { await writeAudit(client, {}, {}); return 1; }; return withMemoryTransaction(this.pool, t, ["s"], handler); }`);
    const notAWrapper = klass(`async m(t: string) { return somethingElse(this.pool, t, async (client: unknown) => { await writeAudit(client, {}, {}); return 1; }); }`); // riktig form, men funksjonen er ingen transaksjonshjelper
    for (const [name, source] of Object.entries({ helperIgnoresClient, wrongCallee, handlerByName, notAWrapper })) {
      expect(proveAuditInSameTransaction(source, TARGET), name).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    }
  });

  it("feller: writeAudit fra feil modul, manglende transaksjonshjelper, ukjent klasse og ukjent metode", () => {
    const body = `async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await writeAudit(client, {}, {}); return 1; }); }`;
    expect(proveAuditInSameTransaction(klass(body, `import { writeAudit } from "./lokal.ts";\nimport { withMemoryTransaction } from "@jarvis/memory";\n`), TARGET).code).toBe("write_audit_not_imported_from_core");
    expect(proveAuditInSameTransaction(klass(body, `import { writeAudit } from "@jarvis/core";\nimport { withMemoryTransaction } from "./lokal.ts";\n`), TARGET).code).toBe("transaction_wrapper_not_imported");
    expect(proveAuditInSameTransaction(klass(body), { scope: "Annen", method: "m" }).code).toBe("scope_not_found");
    expect(proveAuditInSameTransaction(klass(body), { scope: "Svc", method: "finnes_ikke" }).code).toBe("method_not_found");
  });

  it("hjelperne for dispatch- og kall-kontroll feller også (case uten kallet, metode uten kallet, fil uten/med writeAudit)", () => {
    const transport = `switch (a) { case "x": { return this.svc.gjor(1); } case "y": { return 2; } }`;
    expect(caseCalls(transport, "x", "gjor")).toBe(true);
    expect(caseCalls(transport, "y", "gjor")).toBe(false);
    expect(caseCalls(transport, "z", "gjor")).toBe(false);
    expect(methodCalls(klass(`async m() { return this.svc.gjor(); }`), TARGET, "gjor")).toBe(true);
    expect(methodCalls(klass(`async m() { return 1; }`), TARGET, "gjor")).toBe(false);
    expect(fileCalls(`await writeAudit(c, {}, {});`, "writeAudit")).toBe(true);
    expect(fileCalls(`await ctx.writeAudit(c, {}, {});`, "writeAudit")).toBe(true);
    expect(fileCalls(`const x = 1; function writeAudit() {}`, "writeAudit")).toBe(false);
  });
});

const AUDITED = Object.entries(CLASS_C_COVERAGE).filter(([, e]) => e.status === "internal_audited");

/** Handlingen går faktisk til metoden beviset gjelder (ellers kunne beviset gjelde en annen metode enn den som kjører). */
const DISPATCH: Record<string, { file: string; action: string; calls: string; then?: { file: string; scope: string; method: string; calls: string } }> = {
  "situations.subscribe": { file: "modules/situations/src/signals-transport.ts", action: "subscribe", calls: "subscribe" },
  "situations.set_subscription_enabled": { file: "modules/situations/src/signals-transport.ts", action: "set_subscription_enabled", calls: "setEnabled" },
  "situations.remove_subscription": { file: "modules/situations/src/signals-transport.ts", action: "remove_subscription", calls: "remove" },
  "situations.set_critical_quiet_bypass": { file: "modules/situations/src/signals-transport.ts", action: "set_critical_quiet_bypass", calls: "setCriticalQuietBypass" },
  "situations.reset_rule_tuning": { file: "modules/situations/src/signals-transport.ts", action: "reset_rule_tuning", calls: "resetTuning" },
  "executive.record_evolution_decision": {
    file: "modules/executive/src/transport.ts", action: "record_evolution_decision", calls: "recordEvolutionDecision",
    then: { file: "modules/executive/src/service.ts", scope: "ExecutiveService", method: "recordEvolutionDecision", calls: "record" }
  }
};

describe("B: hver `internal_audited`-handling har et bevis som holder mot den FAKTISKE koden", () => {
  it("settet er pinnet (seks handlinger), og hver har audit_proof", () => {
    expect(AUDITED.map(([key]) => key).sort()).toEqual([
      "executive.record_evolution_decision", "situations.remove_subscription", "situations.reset_rule_tuning", "situations.set_critical_quiet_bypass", "situations.set_subscription_enabled", "situations.subscribe"
    ]);
    for (const [key, entry] of AUDITED) expect(entry.audit_proof, key).toBeDefined();
  });

  it("revisjonsraden skrives i samme transaksjon, med transaksjonsklienten (AST-bevis mot kildefilen)", () => {
    for (const [key, entry] of AUDITED) {
      const proof = entry.audit_proof!;
      const result = proveAuditInSameTransaction(read(proof.file), { scope: proof.scope, method: proof.method }, proof.file);
      expect(result, `${key}: ${proof.file} ${proof.scope}.${proof.method}`).toMatchObject({ ok: true, code: "audit_in_same_transaction" });
      expect(result.line).toBeGreaterThan(0);
    }
  });

  it("handlingen går faktisk til metoden beviset gjelder (transport-case kaller metoden)", () => {
    expect(Object.keys(DISPATCH).sort()).toEqual(AUDITED.map(([key]) => key).sort());
    for (const [key, entry] of AUDITED) {
      const d = DISPATCH[key]!;
      expect(caseCalls(read(d.file), d.action, d.calls), `${key}: ${d.file} case "${d.action}" kaller ikke ${d.calls}`).toBe(true);
      if (d.then !== undefined) expect(methodCalls(read(d.then.file), { scope: d.then.scope, method: d.then.method }, d.then.calls), `${key}: ${d.then.scope}.${d.then.method} kaller ikke ${d.then.calls}`).toBe(true);
      // for handlinger uten andre ledd er beviset metoden transporten kaller
      if (d.then === undefined) expect(entry.audit_proof!.method, key).toBe(d.calls);
    }
  });
});

/** Metodene der «ingen revisjon i samme transaksjon» er det som holder handlingen utenfor `internal_audited`. Endrer noen tjenesten til å skrive revisjon, feiler testen og handlingen skal flyttes til `internal_audited`. */
const UNPROVEN = [
  { key: "situations.set_notification_policy", file: "modules/situations/src/service.ts", scope: "SituationEngine", method: "setNotificationPolicy" },
  { key: "situations.set_autonomy_policy", file: "modules/situations/src/service.ts", scope: "SituationEngine", method: "setAutonomyPolicy" },
  { key: "situations.clear_autonomy_policy", file: "modules/situations/src/service.ts", scope: "SituationEngine", method: "clearAutonomyPolicyScopes" },
  { key: "situations.release_stuck_act_claim", file: "modules/situations/src/service.ts", scope: "SituationEngine", method: "releaseStuckActClaim" },
  { key: "comms.authorize_account", file: "modules/comms/src/store.ts", scope: "CommsStore", method: "authorizeAccount" },
  { key: "comms.decide_contact_conflict", file: "modules/comms/src/store.ts", scope: "CommsStore", method: "decideContactConflict" }
] as const;
/** Filene som ALDRI skriver revisjonsrader (dekker de øvrige `internal_registration`-handlingene i comms-laget og identitetsgrafen). */
const NO_AUDIT_FILES = ["modules/comms/src/store.ts", "modules/comms/src/meetings.ts", "modules/comms/src/contacts.ts", "modules/comms/src/owner-actions.ts", "modules/conversation-graph/src/service.ts"] as const;

describe("C: handlinger uten bevist revisjon står fortsatt som utsatt, og begrunnelsen er selv vaktet", () => {
  it("de ti `internal_registration`-handlingene er pinnet, og ingen av dem er internal_audited", () => {
    const keys = Object.entries(CLASS_C_COVERAGE).filter(([, e]) => e.category === "internal_registration").map(([key]) => key).sort();
    expect(keys).toEqual([
      "comms.authorize_account", "comms.contacts_unlink", "comms.decide_contact_conflict", "comms.meeting_confirm_participant", "comms.meeting_decide_commitment", "comms.meeting_ingest_text",
      "situations.clear_autonomy_policy", "situations.release_stuck_act_claim", "situations.set_autonomy_policy", "situations.set_notification_policy"
    ]);
    for (const key of keys) expect(CLASS_C_COVERAGE[key]!.status, key).toBe("deferred");
  });

  it("metodene uten revisjon i samme transaksjon kan IKKE bevises (feller når tjenesten begynner å skrive revisjon: flytt da handlingen til internal_audited)", () => {
    for (const u of UNPROVEN) {
      expect(CLASS_C_COVERAGE[u.key], u.key).toMatchObject({ status: "deferred", category: "internal_registration" });
      const result = proveAuditInSameTransaction(read(u.file), { scope: u.scope, method: u.method }, u.file);
      expect(result.ok, `${u.key}: ${u.scope}.${u.method} skriver nå revisjon i samme transaksjon (flytt til internal_audited)`).toBe(false);
      expect(["no_audit_in_transaction", "write_audit_not_imported_from_core"], `${u.key}: ${result.code}`).toContain(result.code);
    }
  });

  it("comms-laget og identitetsgrafen skriver aldri revisjonsrader (writeAudit finnes ikke i filene)", () => {
    for (const file of NO_AUDIT_FILES) expect(fileCalls(read(file), "writeAudit"), `${file} kaller writeAudit: kartleggingen i manifestet er foreldet`).toBe(false);
  });
});

const CONTROL_EFFECT: Record<string, Pick<ClassCCoverageEntry, "status" | "category">> = {
  "finance_neonomics.revoke_consent": { status: "deferred", category: "finance_owner_gated" },
  "finance_wallester.unfreeze_card": { status: "deferred", category: "finance_owner_gated" },
  "executive.record_evolution_decision": { status: "internal_audited" },
  "situations.reset_rule_tuning": { status: "internal_audited" },
  "situations.clear_autonomy_policy": { status: "deferred", category: "internal_registration" },
  "comms.contacts_unlink": { status: "deferred", category: "internal_registration" },
  ...Object.fromEntries([
    "growth_googleads.pause_ad", "growth_googleads.pause_ad_group", "growth_googleads.pause_campaign", "growth_googleads.pause_keyword", "growth_linkedin.pause_campaign",
    "growth_metaads.pause_ad", "growth_metaads.pause_ad_set", "growth_metaads.pause_campaign", "growth_tiktok.pause_campaign"
  ].map((key) => [key, { status: "existing_chain" as const }]))
};

describe("D: A-I2 (AUTH2a §4): kontrolleffekt-handlinger utenfor eierlisten har INGEN adapter (en blokkerende adapter ville gjort innstramming/stopp betinget)", () => {
  const adapterKeys = createClassCWiring({ JARVIS_CLASS_C_PIPELINE: "enforce" }).options.classCPipeline?.adapterKeys() ?? [];

  it("beslutningene er pinnet per handling (status og kategori), og ingen har en adapter", () => {
    expect(Object.keys(CONTROL_EFFECT)).toHaveLength(15);
    expect(adapterKeys.length).toBeGreaterThan(20);
    for (const [key, decision] of Object.entries(CONTROL_EFFECT)) {
      const entry = CLASS_C_COVERAGE[key];
      expect(entry, key).toBeDefined();
      expect(entry!.status, key).toBe(decision.status);
      expect(entry!.category, key).toBe(decision.category);
      expect(adapterKeys, `${key}: kontrolleffekt-handling med adapter`).not.toContain(key);
    }
  });
});

describe("E: tabellvakten feller en internal_audited uten bevis, og et bevis på feil status", () => {
  const defs = productionClassCUniverse();
  const adapterKeys = createClassCWiring({ JARVIS_CLASS_C_PIPELINE: "enforce" }).options.classCPipeline?.adapterKeys() ?? [];
  const base = (): Record<string, ClassCCoverageEntry> => ({ ...CLASS_C_COVERAGE });

  it("den faktiske tabellen er konsistent", () => {
    expect(assessClassCCoverage(defs, adapterKeys)).toEqual([]);
  });

  it("internal_audited uten audit_proof feller", () => {
    const coverage = base();
    const entry: ClassCCoverageEntry = { ...coverage["situations.subscribe"]! };
    delete entry.audit_proof;
    coverage["situations.subscribe"] = entry;
    expect(assessClassCCoverage(defs, adapterKeys, coverage)).toEqual([expect.stringContaining("situations.subscribe: erklært internal_audited uten audit_proof")]);
  });

  it("audit_proof på en annen status feller, og en internal_audited med adapter feller", () => {
    const coverage = base();
    coverage["drive.trash"] = { ...coverage["drive.trash"]!, audit_proof: { file: "x.ts", scope: "A", method: "b" } };
    expect(assessClassCCoverage(defs, adapterKeys, coverage)).toEqual([expect.stringContaining("drive.trash: audit_proof er kun tillatt for internal_audited")]);
    expect(assessClassCCoverage(defs, [...adapterKeys, "situations.subscribe"])).toEqual([expect.stringContaining("situations.subscribe: har en registrert adapter men står som internal_audited")]);
  });
});
