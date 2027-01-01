import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assessClassCCoverage, CLASS_C_COVERAGE, type ClassCCoverageEntry } from "@jarvis/tool-gateway";
import { createClassCWiring } from "../src/class-c-wiring.ts";
import { caseCalls, fileCalls, isMutatingSql, mapEntryCalls, methodCalls, proveAuditInSameTransaction } from "./support/audit-proof-ast.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";

/**
 * WP-AUTH2b (punkt 3, `internal_registration`): VAKT for den nye statusen `internal_audited`. En handling kan kun stå der når tjenesten som utfører den SKRIVER REVISJONSRADEN I SAMME TRANSAKSJON som endringen, STRUKTURELT SJEKKET mot den
 * faktiske koden med TypeScript-AST (`support/audit-proof-ast.ts`). Fiksrunde 1 (M1, review A-M1 + B-F4) skjerpet vakten: den ser kun på det som kjører ubetinget på toppnivå i transaksjonsfunksjonen og krever både revisjonen og en annen
 * awaited endring med samme klient. Det er likevel IKKE et atferdsbevis (atferden dekkes av databasetestene per tjeneste, f.eks. `modules/situations/test/wpauth2b-fix1-reset-tuning.test.ts`), og grensene er pinnet her (A4).
 * A: grunnformene; A2: reviewernes syntetiske kilder; A3: SQL-klassifiseringen; A4: kjente grenser; B: bevisene holder mot koden; C: handlinger uten revisjon står fortsatt utsatt; D: A-I2/B-I2-beslutninger er pinnet;
 * E: tabellvakten feller en `internal_audited` uten bevis. Ren filtest (ingen database).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (relative: string): string => readFileSync(join(ROOT, relative), "utf8");

const HEAD = `import { writeAudit } from "@jarvis/core";\nimport { withMemoryTransaction } from "@jarvis/memory";\n`;
const klass = (body: string, head = HEAD): string => `${head}export class Svc {\n${body}\n}\n`;
const TARGET = { scope: "Svc", method: "m" } as const;

describe("A: AST-sjekken feller det den skal felle (og godtar det den skal godta)", () => {
  it("godtar direkte revisjon, revisjon via en hjelper som bruker klienten, og fabrikk med objektmetode og withTenantTransaction (alle med en ekte endring i samme transaksjon)", () => {
    const direct = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); await writeAudit(client, { tenant_id: t }, { type: "x" }); return 1; }); }`);
    expect(proveAuditInSameTransaction(direct, TARGET)).toMatchObject({ ok: true, code: "audit_in_same_transaction" });
    const helper = klass(`private async audit(client: unknown, t: string) { await writeAudit(client, { tenant_id: t }, { type: "x" }); }
      async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (c) => { await c.query("UPDATE x SET a = 1"); await this.audit(c, t); return 1; }); }`);
    expect(proveAuditInSameTransaction(helper, TARGET)).toMatchObject({ ok: true });
    const factory = `import { withTenantTransaction, writeAudit } from "@jarvis/core";\nexport function make(pool: unknown) { return { async record(t: string) { return await withTenantTransaction<number>(pool, t, async (client) => { await client.query("INSERT INTO x (a) VALUES (1)"); await writeAudit(client, {}, {}); return 1; }); } }; }\n`;
    expect(proveAuditInSameTransaction(factory, { scope: "make", method: "record" })).toMatchObject({ ok: true });
  });

  it("feller: revisjon ETTER transaksjonen, mot en annen tilkobling, uten await, uten revisjon, og i en annen metode", () => {
    const after = klass(`async m(t: string) { const r = await withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); return 1; }); await writeAudit(this.pool, { tenant_id: t }, { type: "x" }); return r; }`);
    const otherClient = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); await writeAudit(this.pool, { tenant_id: t }, { type: "x" }); return 1; }); }`);
    const notAwaited = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); writeAudit(client, { tenant_id: t }, { type: "x" }); return 1; }); }`);
    const none = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); return 1; }); }`);
    const otherMethod = klass(`async other(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); await writeAudit(client, {}, {}); return 1; }); }
      async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => client.query("UPDATE x SET a = 1")); }`);
    for (const [name, source] of Object.entries({ after, otherClient, notAwaited, none, otherMethod })) {
      expect(proveAuditInSameTransaction(source, TARGET), name).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    }
  });

  it("feller: hjelper som ikke bruker sin egen klient, en annen funksjon enn writeAudit, en transaksjonsfunksjon som ikke er en inline funksjon, og en funksjon som ikke er en transaksjonshjelper", () => {
    const helperIgnoresClient = klass(`private async audit(client: unknown, t: string) { await writeAudit(this.pool, { tenant_id: t }, { type: "x" }); }
      async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (c) => { await c.query("UPDATE x SET a = 1"); await this.audit(c, t); return 1; }); }`);
    const wrongCallee = klass(`async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); await somethingElse(client, {}, {}); return 1; }); }`);
    const handlerByName = klass(`async m(t: string) { const handler = async (client: unknown) => { await writeAudit(client, {}, {}); return 1; }; return withMemoryTransaction(this.pool, t, ["s"], handler); }`);
    const notAWrapper = klass(`async m(t: string) { return somethingElse(this.pool, t, async (client: unknown) => { await writeAudit(client, {}, {}); return 1; }); }`); // riktig form, men funksjonen er ingen transaksjonshjelper
    for (const [name, source] of Object.entries({ helperIgnoresClient, wrongCallee, handlerByName, notAWrapper })) {
      expect(proveAuditInSameTransaction(source, TARGET), name).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    }
  });

  it("feller: writeAudit fra feil modul, manglende transaksjonshjelper, ukjent klasse og ukjent metode", () => {
    const body = `async m(t: string) { return withMemoryTransaction(this.pool, t, ["s"], async (client) => { await client.query("UPDATE x SET a = 1"); await writeAudit(client, {}, {}); return 1; }); }`;
    expect(proveAuditInSameTransaction(klass(body), TARGET).ok).toBe(true);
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

/** Reviewer A sine syntetiske kilder (`zz-review-a-ast`, ordrett), pluss reviewer B sine (`zz-review-b-nodb`, B4). */
const run = (body: string): string => `${HEAD}export class Svc {\n  async run(id: string) {\n${body}\n  }\n}\n`;
const RUN = { scope: "Svc", method: "run" } as const;
const DML = `await client.query("DELETE FROM x WHERE id=$1", [id]);`;
const AUDIT = `await writeAudit(client, {} as never, {} as never);`;
const TX = (inner: string, name = "client"): string => `return withMemoryTransaction(this.pool, "t", ["home"], async (${name}) => {\n${inner}\n    });`;

const REVIEW_A: Record<string, { ok: boolean; code: string; source: string }> = {
  control_good: { ok: true, code: "audit_in_same_transaction", source: run(`    ${TX(`      ${DML}\n      ${AUDIT}`)}`) },
  audit_before_change_same_tx: { ok: true, code: "audit_in_same_transaction", source: run(`    ${TX(`      ${AUDIT}\n      ${DML}`)}`) },
  try_swallow: { ok: true, code: "audit_in_same_transaction", source: run(`    ${TX(`      ${DML}\n      try { ${AUDIT} } catch { /* svelget */ }`)}`) },
  two_transactions: {
    ok: false, code: "no_change_in_transaction",
    source: run(`    await withMemoryTransaction(this.pool, "t", ["home"], async (client) => { ${DML} });\n    await withMemoryTransaction(this.pool, "t", ["home"], async (client2) => { await writeAudit(client2, {} as never, {} as never); });`)
  },
  change_outside_tx: {
    ok: false, code: "no_change_in_transaction",
    source: run(`    await this.pool.query("DELETE FROM x WHERE id=$1", [id]);\n    await withMemoryTransaction(this.pool, "t", ["home"], async (client) => { ${AUDIT} });`)
  },
  dead_closure: { ok: false, code: "no_audit_in_transaction", source: run(`    ${TX(`      ${DML}\n      const never = async () => { ${AUDIT} };\n      void never;`)}`) },
  after_return: { ok: false, code: "no_audit_in_transaction", source: run(`    ${TX(`      ${DML}\n      return 1;\n      ${AUDIT}`)}`) },
  if_false: { ok: false, code: "no_audit_in_transaction", source: run(`    ${TX(`      ${DML}\n      if (false as boolean) { ${AUDIT} }`)}`) },
  shadowed_other_connection: {
    ok: false, code: "no_audit_in_transaction",
    source: run(`    ${TX(`      ${DML}\n      await this.other.tx(async (client) => { ${AUDIT} });`)}`)
  },
  no_change_at_all: { ok: false, code: "no_change_in_transaction", source: run(`    ${TX(`      ${AUDIT}`)}`) }
};

const act = (body: string): string => `${HEAD}class Svc { constructor(private pool: any) {} async act(flag: boolean) { ${body} } }`;
const UPDATE_T = `await client.query("UPDATE t SET a=1");`;
const TX_ACT = (inner: string): string => `return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${inner} return 1; });`;
const REVIEW_B: Record<string, { code: string; source: string }> = {
  "død gren (if false)": { code: "no_audit_in_transaction", source: act(TX_ACT(`${UPDATE_T} if (false as boolean) { await writeAudit(client, {} as any, {} as any); }`)) },
  "uanropt nøstet funksjon": { code: "no_audit_in_transaction", source: act(TX_ACT(`${UPDATE_T} const unused = async () => { await writeAudit(client, {} as any, {} as any); }; void unused;`)) },
  "mutasjon via annen tilkobling (this.pool) mens revisjonen bruker klienten": { code: "no_change_in_transaction", source: act(TX_ACT(`await this.pool.query("UPDATE t SET a=1"); await writeAudit(client, {} as any, {} as any);`)) },
  "revisjon etter return (uoppnåelig)": { code: "no_audit_in_transaction", source: act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${UPDATE_T} return 1; await writeAudit(client, {} as any, {} as any); });`) },
  "betinget revisjon (som resetTuning FØR fiksrunde 1)": { code: "no_audit_in_transaction", source: act(TX_ACT(`${UPDATE_T} if (flag) { await writeAudit(client, {} as any, {} as any); }`)) }
};

describe("A2: reviewernes syntetiske kilder (M1: A-M1 + B-F4) - negative feller med riktig kode, kontrollene godtas", () => {
  for (const [name, c] of Object.entries(REVIEW_A)) {
    it(`reviewer A: ${name} -> ${c.ok ? "godtas" : `feller (${c.code})`}`, () => {
      expect(proveAuditInSameTransaction(c.source, RUN, "synthetic.ts")).toMatchObject({ ok: c.ok, code: c.code });
    });
  }
  for (const [name, c] of Object.entries(REVIEW_B)) {
    it(`reviewer B: ${name} -> feller (${c.code})`, () => {
      expect(proveAuditInSameTransaction(c.source, { scope: "Svc", method: "act" }, "synthetic.ts")).toMatchObject({ ok: false, code: c.code });
    });
  }
  it("kontroll (B): revisjon uten klient-argument og uten await feller fortsatt", () => {
    for (const audit of [`await writeAudit(this.pool, {} as any, {} as any);`, `writeAudit(client, {} as any, {} as any);`]) {
      expect(proveAuditInSameTransaction(act(TX_ACT(`${UPDATE_T} ${audit}`)), { scope: "Svc", method: "act" })).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    }
  });

  const act2 = (inner: string): string => act(TX_ACT(inner));
  const T_ACT = { scope: "Svc", method: "act" } as const;
  const A = `await writeAudit(client, {} as any, {} as any);`;
  const REJECT: Record<string, { code: string; source: string }> = {
    // betingede og ikke-kjørende steder for REVISJONEN (UPDATE_T gir en reell endring, så det er revisjonen som mangler)
    "revisjon i en løkke": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} for (const x of [1]) { void x; ${A} }`) },
    "revisjon i switch": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} switch (flag) { case true: { ${A} break; } default: break; }`) },
    "revisjon i catch": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} try { await client.query("SELECT 1"); } catch { ${A} }`) },
    "revisjon på høyresiden av &&": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} flag && (await writeAudit(client, {} as any, {} as any));`) },
    "revisjon i en ternær gren": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} void (flag ? await writeAudit(client, {} as any, {} as any) : undefined);`) },
    "revisjon i en etikettert blokk": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} out: { if (flag) break out; ${A} }`) },
    "revisjon som valgfritt kall til en revisjonshjelper (`this.audit?.(klient)`)": {
      code: "no_audit_in_transaction",
      source: `${HEAD}class Svc { private async audit(client: any) { await writeAudit(client, {} as any, {} as any); } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); await this.audit?.(client); return 1; }); } }`
    },
    "revisjon i en nøstet funksjon som kalles": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} const f = async () => { ${A} }; await f();`) },
    "revisjon i en klasseekspresjon": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} const C = class { async go() { ${A} } }; void C;`) },
    "revisjon i en funksjonsdeklarasjon": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} async function f() { ${A} } await f();`) },
    "revisjon etter throw": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} throw new Error("x"); ${A}`) },
    "revisjon etter return i try": { code: "no_audit_in_transaction", source: act2(`try { ${UPDATE_T} return 1; } finally { await client.query("SELECT 1"); } ${A}`) },
    "revisjon i en blokk som skygger klienten": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} { const client = this.pool; await writeAudit(client, {} as any, {} as any); }`) },
    "revisjon i en try-blokk som skygger klienten": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} try { const client = this.pool; await writeAudit(client, {} as any, {} as any); } finally { void 0; }`) },
    "klienten omtilordnes før revisjonen": { code: "no_audit_in_transaction", source: act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${UPDATE_T} client = this.pool; await writeAudit(client, {} as any, {} as any); return 1; });`) },
    "revisjon via alias for klienten": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} const c2 = client; await writeAudit(c2, {} as any, {} as any);`) },
    "revisjon som fyr-og-glem (void)": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} void writeAudit(client, {} as any, {} as any);`) },
    "revisjon i en Promise.all (ikke et direkte awaited kall)": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} await Promise.all([writeAudit(client, {} as any, {} as any)]);`) },
    // betingede og ikke-kjørende steder for ENDRINGEN (revisjonen er ubetinget, så det er endringen som mangler)
    "endring i en if": { code: "no_change_in_transaction", source: act2(`if (flag) { ${UPDATE_T} } ${A}`) },
    "endring i en nøstet funksjon": { code: "no_change_in_transaction", source: act2(`const f = async () => { ${UPDATE_T} }; void f; ${A}`) },
    "endring i en løkke": { code: "no_change_in_transaction", source: act2(`for (const x of [1]) { void x; ${UPDATE_T} } ${A}`) },
    "endring etter return": { code: "no_change_in_transaction", source: act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${A} return 1; ${UPDATE_T} });`) },
    "endring uten await": { code: "no_change_in_transaction", source: act2(`client.query("UPDATE t SET a=1"); ${A}`) },
    "endring på høyresiden av &&": { code: "no_change_in_transaction", source: act2(`flag && (await client.query("UPDATE t SET a=1")); ${A}`) },
    "endring mot en annen tilkobling (alias)": { code: "no_change_in_transaction", source: act2(`const other = this.pool; await other.query("UPDATE t SET a=1"); ${A}`) },
    "kun lesing (SELECT)": { code: "no_change_in_transaction", source: act2(`await client.query("SELECT a FROM t WHERE id = $1", [1]); ${A}`) },
    "kun lås (SELECT ... FOR UPDATE)": { code: "no_change_in_transaction", source: act2(`await client.query("SELECT a FROM t WHERE id = $1 FOR UPDATE", [1]); ${A}`) },
    "kun rådgivende lås": { code: "no_change_in_transaction", source: act2(`await client.query("SELECT pg_advisory_xact_lock(1)"); ${A}`) },
    "SQL i en kommentar": { code: "no_change_in_transaction", source: act2(`await client.query("-- UPDATE t SET a = 1\\nSELECT 1"); ${A}`) },
    "SQL som ikke kan leses statisk (parameter)": {
      code: "no_change_in_transaction",
      source: `${HEAD}class Svc { async act(sql: string) { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query(sql); await writeAudit(client, {} as any, {} as any); return 1; }); } }`
    },
    "SQL fra en funksjon (ikke en const med tekst)": {
      code: "no_change_in_transaction",
      source: `${HEAD}const sqlFor = (): string => "UPDATE t SET a = 1";\nclass Svc { async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query(sqlFor()); await writeAudit(client, {} as any, {} as any); return 1; }); } }`
    },
    "SQL-tekst kun i en strengliteral inne i en SELECT": { code: "no_change_in_transaction", source: act2(`await client.query("SELECT 'delete from t' AS note"); ${A}`) },
    "SQL i en `let` (kan omtilordnes)": { code: "no_change_in_transaction", source: act2(`let sql = "UPDATE t SET a = 1"; await client.query(sql); ${A}`) },
    "endring via en annen metode enn query (`client.copy`)": { code: "no_change_in_transaction", source: act2(`await (client as any).copy("UPDATE t SET a = 1"); ${A}`) },
    // flere betingede og skyggende former (hver for seg, så en svekket regel i vakten ikke kan skjules av en annen)
    "revisjon på høyresiden av ||": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} flag || (await writeAudit(client, {} as any, {} as any));`) },
    "revisjon i en betinget tilordning (??=)": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} let r: any; r ??= await writeAudit(client, {} as any, {} as any);`) },
    "revisjon i en betinget tilordning (||=)": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} let r: any; r ||= await writeAudit(client, {} as any, {} as any);`) },
    "revisjon i en betinget tilordning (&&=)": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} let r: any; r &&= await writeAudit(client, {} as any, {} as any);`) },
    "revisjon i et beregnet klassenavn (klasseuttrykk evalueres ikke som en del av flyten)": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} const C = class { [await writeAudit(client, {} as any, {} as any) as any]() { return 1; } }; void C;`) },
    "revisjon i en blokk som deklarerer klienten som funksjon": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} { function client() { return 1; } await writeAudit(client, {} as any, {} as any); }`) },
    "revisjon i en blokk som deklarerer klienten som klasse": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} { class client {} await writeAudit(client, {} as any, {} as any); }`) },
    "revisjon i en blokk der klienten deklareres ved objektdestrukturering": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} { const { client } = { client: this.pool }; await writeAudit(client, {} as any, {} as any); }`) },
    "revisjon i en blokk der klienten deklareres ved arraydestrukturering": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} { const [client] = [this.pool]; await writeAudit(client, {} as any, {} as any); }`) },
    "klienten omtilordnes med ??=": { code: "no_audit_in_transaction", source: act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${UPDATE_T} client ??= this.pool; await writeAudit(client, {} as any, {} as any); return 1; });`) },
    "klienten omtilordnes inne i en nøstet funksjon": { code: "no_audit_in_transaction", source: act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${UPDATE_T} const swap = () => { client = this.pool; }; swap(); await writeAudit(client, {} as any, {} as any); return 1; });`) },
    // Klasseuttrykk leses ikke i det hele tatt (heller ikke et beregnet medlemsnavn som evalueres ved opprettelsen): strengt, aldri bevis.
    "revisjon i et beregnet feltnavn i et klasseuttrykk": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} const C = class { [await writeAudit(client, {} as any, {} as any)] = 1; }; void C;`) },
    "revisjon i `extends`-uttrykket til et klasseuttrykk": { code: "no_audit_in_transaction", source: act2(`${UPDATE_T} const C = class extends (await writeAudit(client, {} as any, {} as any) as any) {}; void C;`) },
    // Kun `query` regnes som et SQL-kall på klienten: en annen metode med en endrende streng er ikke bevist som en endring.
    "SQL via en annen metode enn `query` (`klient.execute(...)`)": { code: "no_change_in_transaction", source: act2(`await client.execute("UPDATE t SET a = 1"); ${A}`) },
    "klient.release() med SQL-tekst som argument regnes ikke som endring": { code: "no_change_in_transaction", source: act2(`await client.release("INSERT INTO t (a) VALUES (1)"); ${A}`) },
    "revisjonshjelper på et annet objekt (`this.other.audit(klient)`)": {
      code: "no_audit_in_transaction",
      source: `${HEAD}class Svc { private async audit(client: any) { await writeAudit(client, {} as any, {} as any); } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); await this.other.audit(client); return 1; }); } }`
    },
    "revisjonshjelper uten klienten som første argument": {
      code: "no_audit_in_transaction",
      source: `${HEAD}class Svc { private async audit(client: any) { await writeAudit(client, {} as any, {} as any); } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); await this.audit(this.pool); return 1; }); } }`
    },
    "endringshjelper uten klienten som første argument": {
      code: "no_change_in_transaction",
      source: `${HEAD}class Svc { private async apply(client: any) { await client.query("UPDATE t SET a = 1"); } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await this.apply(this.pool); await writeAudit(client, {} as any, {} as any); return 1; }); } }`
    },
    "endringshjelper på et annet objekt (`this.other.apply(klient)`)": {
      code: "no_change_in_transaction",
      source: `${HEAD}class Svc { private async apply(client: any) { await client.query("UPDATE t SET a = 1"); } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await this.other.apply(client); await writeAudit(client, {} as any, {} as any); return 1; }); } }`
    },
    "hjelper som kun leser (SELECT) regnes ikke som endring": {
      code: "no_change_in_transaction",
      source: `${HEAD}class Svc { private async lock(client: any) { await client.query("SELECT pg_advisory_xact_lock(1)"); } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await this.lock(client); await writeAudit(client, {} as any, {} as any); return 1; }); } }`
    },
    "endringshjelper der endringen er betinget i hjelperen": {
      code: "no_change_in_transaction",
      source: `${HEAD}class Svc { private async apply(client: any, flag: boolean) { if (flag) { await client.query("UPDATE t SET a = 1"); } } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await this.apply(client, true); await writeAudit(client, {} as any, {} as any); return 1; }); } }`
    }
  };
  for (const [name, c] of Object.entries(REJECT)) {
    it(`feller: ${name} (${c.code})`, () => {
      expect(proveAuditInSameTransaction(c.source, T_ACT, "synthetic.ts")).toMatchObject({ ok: false, code: c.code });
    });
  }
  // ALLE tilordningsoperatorer mot klientnavnet er en omtilordning (også de sammensatte): vakten kan ikke vite hva klienten er etterpå.
  for (const operator of ["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]) {
    it(`feller: klienten omtilordnes med ${operator} før revisjonen`, () => {
      expect(proveAuditInSameTransaction(act2(`${UPDATE_T} client ${operator} this.pool; ${A}`), T_ACT, "synthetic.ts")).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    });
  }

  const ACCEPT: Record<string, string> = {
    "revisjon i finally (etter endring i try)": act2(`try { ${UPDATE_T} } finally { ${A} }`),
    "revisjon som returneres sist (`return writeAudit(...)`)": act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${UPDATE_T} return writeAudit(client, {} as any, {} as any); });`),
    "revisjon i en ren blokk": act2(`${UPDATE_T} { ${A} }`),
    "endring via en hjelper som selv har et INSERT/UPDATE/DELETE-kall": `${HEAD}class Svc { private async apply(client: any) { await client.query("UPDATE t SET a = 1"); } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await this.apply(client); ${A} return 1; }); } }`,
    "SQL i en lokal const": act2(`const SQL = "DELETE FROM t WHERE id = $1"; await client.query(SQL, [1]); ${A}`),
    "SQL i en modul-const": `${HEAD}const SQL = "INSERT INTO t (a) VALUES ($1)";\nclass Svc { async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query(SQL, [1]); ${A} return 1; }); } }`,
    // Hver form står for seg selv (to i samme kilde lar den ene skjule at den andre ikke leses): verbet og tabellnavnet kan ligge i ulike deler.
    "SQL som mal med substitusjon rett etter verbet (tabellnavnet er et uttrykk)": act2(`await client.query(\`UPDATE \${table} SET a = 1\`); ${A}`),
    "SQL som mal med substitusjon midt i setningen": act2(`await client.query(\`INSERT INTO t (a) VALUES (\${value})\`); ${A}`),
    "SQL som sammenslått tekst (verbet i venstre og resten i høyre operand)": act2(`await client.query("DELETE " + "FROM t"); ${A}`),
    "SQL som sammenslått tekst der kun helheten er endrende (`UPDATE ` + `t SET ...`)": act2(`await client.query("UPDATE " + "t SET a = 1"); ${A}`),
    "SQL som sammenslått tekst over flere ledd i en const": act2(`const SQL = "INSERT " + "INTO " + "t (a) VALUES ($1)"; await client.query(SQL, [1]); ${A}`),
    "non-null-påstand rundt selve kallene (`await klient.query(...)!`)": act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a=1")!; await writeAudit(client, {} as any, {} as any)!; return 1; });`),
    "SQL med store bokstaver og linjeskift": act2(`await client.query("\\n  Update  t\\n  SET a = 1"); ${A}`),
    "transaksjonen awaites i en variabel": act(`const out = await withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${UPDATE_T} ${A} return 1; }); return out;`),
    "transaksjonen i en try på toppnivå": act(`try { return await withMemoryTransaction(this.pool, "t", ["x"], async (client) => { ${UPDATE_T} ${A} return 1; }); } catch { throw new Error("x"); }`),
    "funksjonsuttrykk (ikke pil) som transaksjonsfunksjon": act(`return withMemoryTransaction(this.pool, "t", ["x"], async function (client) { ${UPDATE_T} ${A} return 1; });`),
    "tilordning til en ANNEN variabel i transaksjonsfunksjonen er ikke en omtilordning av klienten": act2(`let n = 0; n = n + 1; n += 1; ${UPDATE_T} ${A}`),
    "endring under en egenskapstilgang og i kallets mottaker (`(await klient.query(...)).rows.map(...)`)": act2(`const ids = (await client.query("UPDATE t SET a = 1 RETURNING id")).rows.map((r: any) => r.id); void ids; ${A}`),
    "endring som argument til et annet awaited kall (`await f(await klient.query(...))`)": act2(`await Promise.resolve(await client.query("UPDATE t SET a = 1")); ${A}`),
    "kall pakket i `satisfies` og typeassertion": act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await (<Promise<unknown>>client.query("UPDATE t SET a=1")); await (writeAudit(client, {} as any, {} as any) satisfies Promise<void>); return 1; });`),
    "typeargument og as/non-null rundt kall": act(`return await withMemoryTransaction<number>(this.pool, "t", ["x"], async (client) => { (await client.query("UPDATE t SET a=1"))!; await (writeAudit(client, {} as any, {} as any) as Promise<void>); return 1; });`)
  };
  for (const [name, source] of Object.entries(ACCEPT)) {
    it(`godtar: ${name}`, () => {
      expect(proveAuditInSameTransaction(source, T_ACT, "synthetic.ts")).toMatchObject({ ok: true, code: "audit_in_same_transaction" });
    });
  }

  it("`auditIsEffect` (kun eksplisitt): revisjonen alene godtas, men aldri uten revisjon, og aldri som standard", () => {
    const only = act2(`${A}`);
    expect(proveAuditInSameTransaction(only, T_ACT)).toMatchObject({ ok: false, code: "no_change_in_transaction" });
    expect(proveAuditInSameTransaction(only, T_ACT, "s.ts", { auditIsEffect: false })).toMatchObject({ ok: false, code: "no_change_in_transaction" });
    expect(proveAuditInSameTransaction(only, T_ACT, "s.ts", { auditIsEffect: true })).toMatchObject({ ok: true, code: "audit_in_same_transaction" });
    const none = act2(`${UPDATE_T}`);
    expect(proveAuditInSameTransaction(none, T_ACT, "s.ts", { auditIsEffect: true })).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    const conditional = act2(`if (flag) { ${A} }`);
    expect(proveAuditInSameTransaction(conditional, T_ACT, "s.ts", { auditIsEffect: true })).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    // en funksjon med uttrykk som kropp returnerer revisjonskallet (`async (klient) => writeAudit(klient, ...)`): det awaites av transaksjonshjelperen
    const expressionBody = act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => writeAudit(client, {} as any, {} as any));`);
    expect(proveAuditInSameTransaction(expressionBody, T_ACT, "s.ts", { auditIsEffect: true })).toMatchObject({ ok: true, code: "audit_in_same_transaction" });
    expect(proveAuditInSameTransaction(expressionBody, T_ACT)).toMatchObject({ ok: false, code: "no_change_in_transaction" });
  });

  it("transaksjonshjelperen selv må kjøre ubetinget og awaites/returneres: i en if, i en nøstet funksjon, uten await og som fyr-og-glem godtas ikke", () => {
    const inner = `async (client) => { ${UPDATE_T} ${A} return 1; }`;
    const wrapped: Record<string, string> = {
      "i en if": act(`if (flag) { return withMemoryTransaction(this.pool, "t", ["x"], ${inner}); } return 0;`),
      "i en nøstet funksjon": act(`const f = () => withMemoryTransaction(this.pool, "t", ["x"], ${inner}); void f; return 0;`),
      "fyr-og-glem": act(`withMemoryTransaction(this.pool, "t", ["x"], ${inner}); return 0;`),
      "etter return": act(`return 0; return withMemoryTransaction(this.pool, "t", ["x"], ${inner});`),
      "på høyresiden av ??": act(`const x = (flag as any) ?? (await withMemoryTransaction(this.pool, "t", ["x"], ${inner})); return x;`)
    };
    for (const [name, source] of Object.entries(wrapped)) expect(proveAuditInSameTransaction(source, T_ACT), name).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
  });

  it("revisjonshjelpere følger de samme reglene: en betinget eller omtilordnet hjelper er ingen revisjonshjelper", () => {
    const helper = (body: string): string => `${HEAD}class Svc { private async audit(client: any) { ${body} } async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); await this.audit(client); return 1; }); } }`;
    expect(proveAuditInSameTransaction(helper(`await writeAudit(client, {} as any, {} as any);`), T_ACT)).toMatchObject({ ok: true });
    for (const body of [`if (client) { await writeAudit(client, {} as any, {} as any); }`, `client = null; await writeAudit(client, {} as any, {} as any);`, `void writeAudit(client, {} as any, {} as any);`, `{ const client = 1; await writeAudit(client, {} as any, {} as any); }`]) {
      expect(proveAuditInSameTransaction(helper(body), T_ACT), body).toMatchObject({ ok: false, code: "no_audit_in_transaction" });
    }
  });
});

describe("A3: SQL-klassifiseringen (`isMutatingSql`): endring er INSERT/UPDATE/DELETE/MERGE/TRUNCATE, ikke lesing og ikke lås", () => {
  it("endrende setninger", () => {
    for (const sql of [
      "INSERT INTO t (a) VALUES (1)", "insert  into t(a) values(1)", "UPDATE t SET a = 1", "update\n  t\n set a = 1", `UPDATE "T" SET a = 1`, "DELETE FROM t WHERE id = 1", "delete\tfrom t", `DELETE FROM "t"`, `INSERT INTO "t" ("a") VALUES ('x')`,
      "MERGE INTO t USING s ON (true) WHEN MATCHED THEN DELETE", "TRUNCATE t", "TRUNCATE TABLE t", "WITH gone AS (DELETE FROM t RETURNING *) SELECT count(*) FROM gone", "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = EXCLUDED.a",
      "SELECT 1; UPDATE t SET a = 2", "UPDATE set_things SET a = 1", "UPDATE  x_  SET a = 1", "UPDATE t SET note = 'x''y' WHERE id = 1"
    ]) expect(isMutatingSql(sql), sql).toBe(true);
  });
  it("ikke-endrende setninger (lesing, lås, kommentarer, tekst i strengliteraler og sitert navn, kolonner som heter noe lignende)", () => {
    for (const sql of [
      "SELECT 1", "SELECT * FROM t WHERE id = $1 FOR UPDATE", "SELECT * FROM t FOR NO KEY UPDATE", "select * from t for  update skip locked", "SELECT * FROM t WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED", "select * from t for no  key update nowait", "SELECT * FROM t FOR UPDATE OF t NOWAIT", "SELECT pg_advisory_xact_lock(hashtext($1))", "SELECT set_config('a', 'b', true)",
      "SELECT updated_at, deleted_at, inserted_by FROM t", "SELECT last_update total FROM t", "SELECT 'delete from t'::text AS note", "SELECT * FROM t WHERE note = 'it''s an update t set a=1'", `SELECT "update", "delete from" FROM t`, "-- UPDATE t SET a = 1\nSELECT 1",
      "/* DELETE FROM t */ SELECT 1", "SELECT * FROM updates", "SELECT * FROM t WHERE on_update = 1", "", "BEGIN", "COMMIT"
    ]) expect(isMutatingSql(sql), sql).toBe(false);
  });
});

describe("A4: KJENTE GRENSER (dokumentert i runbooken): vakten godtar dette fortsatt - databasetestene per tjeneste må dekke det", () => {
  const T_ACT = { scope: "Svc", method: "act" } as const;
  it("flere transaksjoner i samme metode: det holder at ÉN har endring og revisjon (en annen kan endre uten revisjon)", () => {
    const source = act(`await withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE other SET a = 1"); return 1; });\n` +
      `return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); await writeAudit(client, {} as any, {} as any); return 1; });`);
    expect(proveAuditInSameTransaction(source, T_ACT)).toMatchObject({ ok: true });
  });
  it("tidlig return/throw i en if før revisjonen: ikke hver kodevei skriver revisjon", () => {
    const source = act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); if (flag) return 0; await writeAudit(client, {} as any, {} as any); return 1; });`);
    expect(proveAuditInSameTransaction(source, T_ACT)).toMatchObject({ ok: true });
    const thrown = act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); if (flag) throw new Error("x"); await writeAudit(client, {} as any, {} as any); return 1; });`);
    expect(proveAuditInSameTransaction(thrown, T_ACT)).toMatchObject({ ok: true });
  });
  it("SQL mot en annen tabell enn tjenesten påstår, og SQL som aldri treffer en rad: vakten leser ikke skjemaet", () => {
    const source = act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE helt_annen_tabell SET a = 1 WHERE false"); await writeAudit(client, {} as any, {} as any); return 1; });`);
    expect(proveAuditInSameTransaction(source, T_ACT)).toMatchObject({ ok: true });
  });
  it("en svelget revisjonsfeil i try/catch godtas (Postgres avbryter hele transaksjonen ved en feil, så endringen rulles også tilbake)", () => {
    const source = act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); try { await writeAudit(client, {} as any, {} as any); } catch { /* svelget */ } return 1; });`);
    expect(proveAuditInSameTransaction(source, T_ACT)).toMatchObject({ ok: true });
  });
  it("endringshjelper-av-hjelper følges ikke (ett nivå): en hjelper som kun kaller en annen hjelper regnes ikke som endring (feller i trygg retning)", () => {
    const source = `${HEAD}class Svc { private async inner(c: any) { await c.query("UPDATE t SET a = 1"); } private async outer(c: any) { await this.inner(c); }
      async act() { return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await this.outer(client); await writeAudit(client, {} as any, {} as any); return 1; }); } }`;
    expect(proveAuditInSameTransaction(source, T_ACT)).toMatchObject({ ok: false, code: "no_change_in_transaction" });
  });
  it("destrukturerende omtilordning av klienten fanges ikke (dokumentert blindsone; klienten er parameteren i alle faktiske bevis)", () => {
    const source = act(`return withMemoryTransaction(this.pool, "t", ["x"], async (client) => { await client.query("UPDATE t SET a = 1"); ({ client } = { client: this.pool } as any); await writeAudit(client, {} as any, {} as any); return 1; });`);
    expect(proveAuditInSameTransaction(source, T_ACT)).toMatchObject({ ok: true });
  });
});

const AUDITED = Object.entries(CLASS_C_COVERAGE).filter(([, e]) => e.status === "internal_audited");

/** Handlingen går faktisk til metoden beviset gjelder (ellers kunne beviset gjelde en annen metode enn den som kjører). */
const DISPATCH: Record<string, { file: string; action: string; calls: string; map?: string; then?: { file: string; scope: string; method: string; calls: string } }> = {
  // Handlingstabellen i eval-transporten (`EVAL_ACTIONS[handling].run`) i stedet for `switch`: samme krav (oppslaget for handlingen kaller metoden beviset gjelder).
  "eval_lab.set_budget": { file: "apps/api/src/eval-lab.ts", action: "set_budget", calls: "setBudget", map: "EVAL_ACTIONS" },
  // WP-JX4b: sammenslåing/oppdeling (BusinessTransport; registrert kun med JARVIS_CRM_IMPORT=on).
  "business.merge_records": { file: "modules/business/src/transport.ts", action: "merge_records", calls: "mergeRecords" },
  "business.split_merge": { file: "modules/business/src/transport.ts", action: "split_merge", calls: "splitMerge" },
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

describe("B: hver `internal_audited`-handling har en struktursjekk som holder mot den FAKTISKE koden", () => {
  it("settet er pinnet (ni handlinger), og hver har audit_proof", () => {
    expect(AUDITED.map(([key]) => key).sort()).toEqual([
      "business.merge_records", "business.split_merge", "eval_lab.set_budget", "executive.record_evolution_decision", "situations.remove_subscription", "situations.reset_rule_tuning", "situations.set_critical_quiet_bypass", "situations.set_subscription_enabled", "situations.subscribe"
    ]);
    for (const [key, entry] of AUDITED) expect(entry.audit_proof, key).toBeDefined();
  });

  it("handlingstabell-formen godtas bare når oppslaget for akkurat den handlingen kaller metoden", () => {
    const source = `export const T = Object.freeze({ a: { run: (s: any, p: any) => s.doA(p) }, b: { run: (s: any, p: any) => s.doB(p) }, c: { other: (s: any) => s.doA() } });`;
    expect(mapEntryCalls(source, "T", "a", "doA")).toBe(true);
    expect(mapEntryCalls(source, "T", "a", "doB")).toBe(false);
    expect(mapEntryCalls(source, "T", "c", "doA")).toBe(false);
    expect(mapEntryCalls(source, "T", "d", "doA")).toBe(false);
    expect(mapEntryCalls(source, "U", "a", "doA")).toBe(false);
  });

  it("`audit_is_effect` er kun satt for executive.record_evolution_decision (revisjonen ER effekten); alle de andre må ha en annen endring i samme transaksjon", () => {
    expect(AUDITED.filter(([, entry]) => entry.audit_proof!.audit_is_effect === true).map(([key]) => key)).toEqual(["executive.record_evolution_decision"]);
    for (const [key, entry] of AUDITED) expect(entry.audit_proof!.audit_is_effect === undefined || entry.audit_proof!.audit_is_effect === true, key).toBe(true);
  });

  it("revisjonsraden OG en annen endring står i samme transaksjon, med transaksjonsklienten (struktursjekk mot kildefilen)", () => {
    for (const [key, entry] of AUDITED) {
      const proof = entry.audit_proof!;
      const target = { scope: proof.scope, method: proof.method };
      const result = proveAuditInSameTransaction(read(proof.file), target, proof.file, { auditIsEffect: proof.audit_is_effect === true });
      expect(result, `${key}: ${proof.file} ${proof.scope}.${proof.method}`).toMatchObject({ ok: true, code: "audit_in_same_transaction" });
      expect(result.line).toBeGreaterThan(0);
      // uten unntaket står kun den eksplisitt merkede handlingen igjen uten annen endring
      const strict = proveAuditInSameTransaction(read(proof.file), target, proof.file);
      expect(strict.ok, `${key}: ${strict.code}`).toBe(proof.audit_is_effect !== true);
      if (proof.audit_is_effect === true) expect(strict.code, key).toBe("no_change_in_transaction");
    }
  });

  it("handlingen går faktisk til metoden beviset gjelder (transport-case kaller metoden)", () => {
    expect(Object.keys(DISPATCH).sort()).toEqual(AUDITED.map(([key]) => key).sort());
    for (const [key, entry] of AUDITED) {
      const d = DISPATCH[key]!;
      const dispatched = d.map === undefined ? caseCalls(read(d.file), d.action, d.calls) : mapEntryCalls(read(d.file), d.map, d.action, d.calls);
      expect(dispatched, `${key}: ${d.file} «${d.action}» kaller ikke ${d.calls}`).toBe(true);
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
  // WP-AUTONOMY1: revisjonen går via en injisert krok (samme transaksjon, men ikke AST-bevisbar): utsatt, ikke internal_audited (databasetesten er beviset).
  { key: "situations.restore_autonomy_policy", file: "modules/situations/src/service.ts", scope: "SituationEngine", method: "restoreAutonomyPolicies" },
  { key: "situations.release_stuck_act_claim", file: "modules/situations/src/service.ts", scope: "SituationEngine", method: "releaseStuckActClaim" },
  { key: "comms.authorize_account", file: "modules/comms/src/store.ts", scope: "CommsStore", method: "authorizeAccount" },
  { key: "comms.decide_contact_conflict", file: "modules/comms/src/store.ts", scope: "CommsStore", method: "decideContactConflict" },
  // WP-JX5a: nummerkonfigurasjon og innleggelse i den utgående køen skriver telefonitabellene uten revisjonsrad (gatewayen reviderer kallet).
  { key: "telephony.configure_number", file: "modules/telephony/src/admin.ts", scope: "AdminService", method: "configureNumber" },
  { key: "telephony.enqueue_call", file: "modules/telephony/src/outbound.ts", scope: "OutboundService", method: "enqueue" }
] as const;
/** Filene som ALDRI skriver revisjonsrader (dekker de øvrige `internal_registration`-handlingene i comms-laget, identitetsgrafen og telefonikjernen). */
const NO_AUDIT_FILES = ["modules/comms/src/store.ts", "modules/comms/src/meetings.ts", "modules/comms/src/contacts.ts", "modules/comms/src/owner-actions.ts", "modules/conversation-graph/src/service.ts", "modules/telephony/src/admin.ts", "modules/telephony/src/outbound.ts", "modules/telephony/src/store.ts"] as const;

describe("C: handlinger uten revisjon i samme transaksjon står fortsatt som utsatt, og begrunnelsen er selv vaktet", () => {
  it("de femten `internal_registration`-handlingene er pinnet, og ingen av dem er internal_audited", () => {
    const keys = Object.entries(CLASS_C_COVERAGE).filter(([, e]) => e.category === "internal_registration").map(([key]) => key).sort();
    expect(keys).toEqual([
      "comms.authorize_account", "comms.contacts_unlink", "comms.decide_contact_conflict", "comms.meeting_confirm_participant", "comms.meeting_decide_commitment", "comms.meeting_ingest_text",
      "executive.restore_autonomy_binding", "executive.set_autonomy_binding",
      "situations.clear_autonomy_policy", "situations.release_stuck_act_claim", "situations.restore_autonomy_policy", "situations.set_autonomy_policy", "situations.set_notification_policy",
      "telephony.configure_number", "telephony.enqueue_call"
    ].sort());
    for (const key of keys) expect(CLASS_C_COVERAGE[key]!.status, key).toBe("deferred");
  });

  it("metodene uten revisjon i samme transaksjon kan IKKE godtas (feller når tjenesten begynner å skrive revisjon: flytt da handlingen til internal_audited)", () => {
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

/** B-I2 (review B): stopp-/avbrytelseshandlinger som står UTEN adapter. En blokkerende adapter ville gjort stoppen betinget (samme resonnement som A-I2): en fremtidig adapter må være en bevisst, navngitt beslutning, aldri en bieffekt. */
const STOP_ACTIONS: Record<string, Pick<ClassCCoverageEntry, "status" | "category">> = {
  "n8n.deactivate_workflow": { status: "deferred", category: "no_readback_action" },
  "github.cancel_workflow_run": { status: "deferred", category: "async_effect" },
  "finance_vipps.cancel_payment": { status: "deferred", category: "finance_owner_gated" },
  "finance_wallester.close_card": { status: "deferred", category: "finance_owner_gated" },
  "business.cancel_followup": { status: "deferred", category: "no_readback_action" },
  "situations.release_stuck_act_claim": { status: "deferred", category: "internal_registration" }
};

describe("D: A-I2 (AUTH2a §4) og B-I2 (fiksrunde 1): kontrolleffekt- og stopp-handlinger utenfor eierlisten har INGEN adapter (en blokkerende adapter ville gjort innstramming/stopp betinget)", () => {
  const adapterKeys = createClassCWiring({ JARVIS_CLASS_C_PIPELINE: "enforce" }).options.classCPipeline?.adapterKeys() ?? [];

  it("A-I2: beslutningene er pinnet per handling (status og kategori), og ingen har en adapter", () => {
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

  it("B-I2: de seks stopp-/avbrytelseshandlingene står som utsatt (samme kategori som i dag) og har ingen adapter", () => {
    expect(Object.keys(STOP_ACTIONS)).toHaveLength(6);
    for (const [key, decision] of Object.entries(STOP_ACTIONS)) {
      const entry = CLASS_C_COVERAGE[key];
      expect(entry, key).toBeDefined();
      expect(entry!.status, key).toBe(decision.status);
      expect(entry!.category, key).toBe(decision.category);
      expect(adapterKeys, `${key}: stopp-handling med adapter (krever en bevisst, navngitt beslutning)`).not.toContain(key);
    }
    // listene er disjunkte: en handling står i én beslutningsliste
    expect(Object.keys(STOP_ACTIONS).filter((key) => key in CONTROL_EFFECT)).toEqual([]);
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
