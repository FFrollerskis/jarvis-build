import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionActionClass } from "@jarvis/contracts";
import { CONNECTION_CANDIDATES_MAX, ConnectionAccessGate, PgConnectionAuditSink, PgConnectionReader, type ConnectionGateOutcome, type ConnectionGateRequest, type ConnectionInvalidReport } from "../src/index.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";
import { RecordingConnectionSignalSink, testCatalog } from "./support/connections-fakes.ts";

/**
 * WP-MC6a (K4, K6): `ConnectionAccessGate` mot EKTE Postgres med RUNTIME-rollen (RLS FORCE, SELECT-only): uregistrert er legacy, en annen tenants/miljøs rad påvirker aldri, hver status gir riktig svar UMIDDELBART (ingen cache), delegerte tilkoblinger følger medlemskap og
 * organisasjonens livssyklus per kall, provider-verifisering sperrer kun AI-provider/delegert med persondata, avsluttede rader presses sammen så en connector med lang historikk aldri låser seg, og en rad som ikke lar seg tolke er utilgjengelig. Alt sammensatt.
 */
const A = "tenant-a";
const B = "tenant-b";
const DENY: ConnectionGateOutcome = { kind: "deny", reason: "connection_unavailable" };

let kit: ConnectionsKit;
let reader: PgConnectionReader;
let audit: PgConnectionAuditSink;
const signals = new RecordingConnectionSignalSink();
const invalid: ConnectionInvalidReport[] = [];
let queries = 0;
const countingReader = {
  candidates: (q: Parameters<PgConnectionReader["candidates"]>[0]) => {
    queries += 1;
    return reader.candidates(q);
  },
  providerRows: (q: Parameters<PgConnectionReader["providerRows"]>[0]) => {
    queries += 1;
    return reader.providerRows(q);
  }
};

const gate = (mode: "observe" | "enforce" = "enforce", extra: { environment?: "prod" | "staging"; now?: () => Date; reader?: PgConnectionReader | typeof countingReader } = {}): ConnectionAccessGate =>
  new ConnectionAccessGate({ mode, environment: extra.environment ?? "prod", catalog: testCatalog(), reader: extra.reader ?? countingReader, audit, signals, ...(extra.now !== undefined ? { now: extra.now } : {}) });

const slack = (tenant: string, person = "p-caller", cls: ConnectionActionClass = "B"): ConnectionGateRequest => ({
  tenant_id: tenant, person_id: person, tool_id: "slack", action: "send_message", action_class: cls, credential_ref: "JARVIS_SLACK_BOT_TOKEN"
});
const mail = (tenant: string, person: string, cls: ConnectionActionClass = "A"): ConnectionGateRequest => ({
  tenant_id: tenant, person_id: person, tool_id: "email", action: "read", action_class: cls, credential_ref: "JARVIS_EMAIL_TOKEN"
});
const ai = (tenant: string, cls: ConnectionActionClass = "B"): ConnectionGateRequest => ({
  tenant_id: tenant, person_id: "p-caller", tool_id: "openai_images", action: "generate", action_class: cls, credential_ref: "OPENAI_API_KEY"
});

let tenantSeq = 0;
async function freshTenant(): Promise<string> {
  const tenant = `tenant-g${++tenantSeq}`;
  await kit.addTenant(tenant);
  return tenant;
}

/** En aktiv delegert tilkobling for personen. En delegert tilkobling bærer ALLTID persondata (registreringsregelen), så provider-verifiseringen for connectoren er godkjent her: sperren er testet for seg i E. */
async function delegatedRow(tenant: string, person: string): Promise<Awaited<ReturnType<ConnectionsKit["active"]>>> {
  const row = await kit.active({ tenant_id: tenant, mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE" });
  await kit.passProvider(tenant, "gmail");
  return row;
}

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-gate", [A, B]);
  reader = new PgConnectionReader(kit.db.app, { onInvalid: (r) => void invalid.push(r) });
  audit = new PgConnectionAuditSink(kit.db.app);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("A: uregistrert, tenant og miljø", () => {
  it("ingen registrert rad: legacy, og ingen revisjon (den eldre stien er uendret)", async () => {
    const t = await freshTenant();
    for (const mode of ["enforce", "observe"] as const) expect(await gate(mode).evaluate(slack(t)), mode).toEqual({ kind: "legacy" });
    expect(await kit.auditCount(t, "connection.")).toBe(0);
  });

  it("en annen tenants rad påvirker aldri: B har en tilbakekalt slack-rad; A er legacy, B er nektet (også for en person som aldri har hørt om raden)", async () => {
    const t1 = await freshTenant();
    const t2 = await freshTenant();
    const row = await kit.register({ tenant_id: t2 });
    await kit.registry.revoke(t2, row.connection_id, "owner_decision", ACTOR);
    expect(await gate().evaluate(slack(t1))).toEqual({ kind: "legacy" });
    expect(await gate().evaluate(slack(t2))).toEqual(DENY);
    expect(await gate().evaluate(slack(t2, "p-someone-else"))).toEqual(DENY);
    // RLS: runtime-rollen i tenantens kontekst ser kun egne rader (leseren er bundet til kallets tenant)
    const mine = await reader.candidates({ tenant_id: t1, environment: "prod", connector_ids: ["slack"], person_id: "p-caller" });
    expect(mine).toEqual({ candidates: [], invalid: 0 });
  });

  it("miljø: en rad i staging styrer ikke en prod-prosess, og omvendt", async () => {
    const t = await freshTenant();
    const row = await kit.register({ tenant_id: t, environment: "staging" });
    await kit.registry.revoke(t, row.connection_id, "owner_decision", ACTOR);
    expect(await gate("enforce", { environment: "prod" }).evaluate(slack(t))).toEqual({ kind: "legacy" });
    expect(await gate("enforce", { environment: "staging" }).evaluate(slack(t))).toEqual(DENY);
  });

  it("en connector i katalogen uten registrert rad, mens en ANNEN connector er registrert: den uregistrerte forblir legacy (kalender vs disk på samme ref)", async () => {
    const t = await freshTenant();
    const cal = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    await kit.registry.revoke(t, cal.connection_id, "owner_decision", ACTOR);
    const call = (tool: string): ConnectionGateRequest => ({ tenant_id: t, person_id: "p-caller", tool_id: tool, action: "read", action_class: "A", credential_ref: "JARVIS_GOOGLE_TOKEN" });
    expect(await gate().evaluate(call("calendar"))).toEqual(DENY);
    expect(await gate().evaluate(call("drive"))).toEqual({ kind: "legacy" });
    // ukjent verktøy på den delte refen gir begge connectorene (fail closed): kalenderens revoke slår til
    expect(await gate().evaluate(call("something_else"))).toEqual(DENY);
  });
});

describe("B: hver status gir riktig svar UMIDDELBART", () => {
  it("pending (kun klasse A) -> aktiv -> degradert -> suspendert -> gjenopptatt -> tilbakekalt -> avviklet -> ny aktiv rad; hvert skifte slår gjennom i neste kall uten cache", async () => {
    const t = await freshTenant();
    const row = await kit.register({ tenant_id: t });
    const g = gate();
    expect((await g.evaluate(slack(t, "p-caller", "A"))).kind).toBe("allow");
    expect(await g.evaluate(slack(t, "p-caller", "B"))).toEqual(DENY);
    const ref = await kit.secretRef(t, "prod", "slack");
    await kit.registry.link(t, row.connection_id, ref, ACTOR);
    await kit.registry.recordVerification(t, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await kit.registry.activate(t, row.connection_id, ACTOR);
    for (const cls of ["A", "B", "C", "D"] as ConnectionActionClass[]) expect(await g.evaluate(slack(t, "p-caller", cls)), cls).toEqual({ kind: "allow", connection_ids: [row.connection_id] });
    await kit.registry.markDegraded(t, row.connection_id, "rotation_overdue", ACTOR);
    expect((await g.evaluate(slack(t))).kind).toBe("allow");
    await kit.registry.markRecovered(t, row.connection_id, ACTOR);
    await kit.registry.suspend(t, row.connection_id, "owner_decision", ACTOR);
    expect(await g.evaluate(slack(t))).toEqual(DENY);
    expect(await g.evaluate(slack(t, "p-caller", "A"))).toEqual(DENY);
    await kit.registry.resume(t, row.connection_id, "owner_decision", ACTOR);
    expect((await g.evaluate(slack(t))).kind).toBe("allow");
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect(await g.evaluate(slack(t))).toEqual(DENY);
    await kit.registry.retire(t, row.connection_id, "owner_decision", ACTOR);
    expect(await g.evaluate(slack(t))).toEqual(DENY);
    // en NY tilgjengelig rad slår en avviklet (A10)
    const fresh = await kit.active({ tenant_id: t });
    expect(await g.evaluate(slack(t))).toEqual({ kind: "allow", connection_ids: [fresh.connection_id] });
    // revisjonen: kun faste koder, i runtime-rollens skrivestil. (Fiks-runde 1, F4 + fiksrunde 2, F2: de to nektelsene mot den SUSPENDERTE tilkoblingen er klasse B og deretter A; handlingsklassen er med i dedupe-nøkkelen, så de er TO rader (en for hver klasse), og avgjørelsen er nektelse begge ganger, se over.)
    const denied = await kit.auditRows(t, "connection.denied");
    expect(denied.map((r) => r.reason)).toEqual(["connection_pending_write", "connection_suspended", "connection_suspended", "connection_revoked", "connection_retired"]);
    expect(denied.map((r) => r.payload["action_class"])).toEqual(["B", "B", "A", "B", "B"]);
    for (const r of denied) {
      expect(r.decision).toBe("DENY");
      expect(r.person_id).toBe("p-caller");
      expect(r.tool_id).toBe("slack");
      expect(Object.keys(r.payload).sort()).toEqual(["action", "action_class", "code", "connection_id", "connector_ids", "environment", "mode", "tool_id"]);
      expect(JSON.stringify(r.payload)).not.toMatch(/acct_|sref_|JARVIS_/);
    }
    expect(signals.signals.filter((s) => s.tenant_id === t && s.kind === "denied")).toHaveLength(5);
  });

  it("observe: samme rader gir legacy og connection.would_deny (ALLOW, would_deny), aldri connection.denied", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.suspend(t, row.connection_id, "owner_decision", ACTOR);
    expect(await gate("observe").evaluate(slack(t))).toEqual({ kind: "legacy" });
    expect(await kit.auditCount(t, "connection.denied")).toBe(0);
    const rows = await kit.auditRows(t, "connection.would_deny");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "connection_suspended" });
    expect(rows[0]!.payload).toMatchObject({ mode: "observe", would_deny: true, connection_id: row.connection_id });
  });

  it("en utløpt verifisering sperrer aldri (D-41: måling, ikke sperre): en aktiv rad med passert frist er fortsatt tillatt", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await kit.poison(row.connection_id, "verification_status = 'expired', verification_expires_at = '2020-01-01T00:00:00Z'");
    expect((await gate().evaluate(slack(t))).kind).toBe("allow");
    // en forgiftet frist (utenfor det klientene kan tolke) leses som utløpt, og er fortsatt ikke en sperre
    await kit.poison(row.connection_id, "verification_expires_at = 'infinity'");
    expect((await gate().evaluate(slack(t))).kind).toBe("allow");
  });

  it("revoke og nye kall: 30 parallelle kall rett etter en tilbakekalling er alle nektet (ingen cache, ingen forsinkelse)", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const g = gate();
    expect((await Promise.all(Array.from({ length: 10 }, () => g.evaluate(slack(t))))).every((o) => o.kind === "allow")).toBe(true);
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const after = await Promise.all(Array.from({ length: 30 }, () => g.evaluate(slack(t))));
    expect(after.every((o) => o.kind === "deny")).toBe(true);
    expect(new Set(after.map((o) => JSON.stringify(o)))).toEqual(new Set([JSON.stringify(DENY)]));
  });

  it("ingen lekkede klienter: etter alle kallene er alle runtime-klienter levert tilbake", async () => {
    const t = await freshTenant();
    await kit.active({ tenant_id: t });
    await Promise.all(Array.from({ length: 25 }, () => gate().evaluate(slack(t))));
    expect(kit.db.app.waitingCount).toBe(0);
    expect(kit.db.app.idleCount).toBe(kit.db.app.totalCount);
  });
});

describe("C: avsluttede rader presses sammen, og taket er fail closed", () => {
  it("en connector med lang historikk (60 avviklet + 60 tilbakekalt) leses som to representanter og låser seg aldri; en ny aktiv rad gir allow når de tilbakekalte er avviklet (deny-wins, F1: til da stopper de connectoren)", async () => {
    const t = await freshTenant();
    for (let i = 0; i < 60; i += 1) {
      const retired = await kit.register({ tenant_id: t });
      await kit.registry.retire(t, retired.connection_id, "owner_decision", ACTOR);
    }
    for (let i = 0; i < 60; i += 1) {
      const revoked = await kit.register({ tenant_id: t });
      await kit.registry.revoke(t, revoked.connection_id, "owner_decision", ACTOR);
    }
    const found = await reader.candidates({ tenant_id: t, environment: "prod", connector_ids: ["slack"], person_id: "p-caller" });
    expect(found.invalid).toBe(0);
    expect(found.candidates.map((c) => c.row.status).sort()).toEqual(["retired", "revoked"]);
    // alle avsluttet: den alvorligste koden (revoked), aldri row_invalid
    expect(await gate().evaluate(slack(t))).toEqual(DENY);
    expect((await kit.auditRows(t, "connection.denied"))[0]!.reason).toBe("connection_revoked");
    await kit.active({ tenant_id: t });
    // deny-wins (F1): de tilbakekalte radene stopper connectoren selv om en ny rad er aktiv, til eieren har avviklet dem (retire); porten leser kun den sist endrede tilbakekalte raden, så hver avvikling avslører neste
    expect(await gate().evaluate(slack(t))).toEqual(DENY);
    for (const stopped of await kit.registry.list(t, { statuses: ["revoked"] })) await kit.registry.retire(t, stopped.connection_id, "owner_decision", ACTOR);
    expect((await gate().evaluate(slack(t))).kind).toBe("allow");
  }, 120_000);

  it(`over ${CONNECTION_CANDIDATES_MAX} LEVENDE rader for én connector i én tenant og ett miljø er listen ikke til å stole på: nektet (row_invalid), også for klasse A`, async () => {
    const t = await freshTenant();
    for (let i = 0; i < CONNECTION_CANDIDATES_MAX; i += 1) await kit.register({ tenant_id: t });
    expect((await gate().evaluate(slack(t, "p-caller", "A"))).kind).toBe("allow");
    await kit.register({ tenant_id: t });
    expect(await gate().evaluate(slack(t, "p-caller", "A"))).toEqual(DENY);
    expect((await kit.auditRows(t, "connection.denied")).at(-1)!.reason).toBe("row_invalid");
    expect(await gate("observe").evaluate(slack(t))).toEqual({ kind: "legacy" });
  }, 120_000);
});

describe("D: delegerte tilkoblinger følger medlemskap og organisasjon PER KALL", () => {
  it("egen person: brukbart medlem tillater alle klasser; en annen person er legacy; ingen svar avhenger av et sveip", async () => {
    const t = await freshTenant();
    const p1 = await kit.member(t);
    const p2 = await kit.member(t);
    const row = await delegatedRow(t, p1);
    for (const cls of ["A", "B", "C", "D"] as ConnectionActionClass[]) expect(await gate().evaluate(mail(t, p1, cls)), cls).toEqual({ kind: "allow", connection_ids: [row.connection_id] });
    expect(await gate().evaluate(mail(t, p2))).toEqual({ kind: "legacy" });
    expect(await gate().evaluate(mail(t, "p-not-a-member"))).toEqual({ kind: "legacy" });
  });

  it("leseren leser ALDRI andre personers delegerte rader (SQL-filteret, ikke bare beslutningen): tre personer har hver en delegert rad, og en organisasjonseid rad finnes; hver person ser kun sin egen og den organisasjonseide", async () => {
    const t = await freshTenant();
    const [p1, p2, p3, p4] = [await kit.member(t), await kit.member(t), await kit.member(t), await kit.member(t)];
    const rows = [await delegatedRow(t, p1), await delegatedRow(t, p2), await delegatedRow(t, p3)];
    const org = await kit.active({ tenant_id: t, connector_id: "gmail" });
    const read = async (person: string) => (await reader.candidates({ tenant_id: t, environment: "prod", connector_ids: ["gmail"], person_id: person })).candidates.map((c) => c.row.connection_id).sort();
    expect(await read(p1)).toEqual([org.connection_id, rows[0]!.connection_id].sort());
    expect(await read(p2)).toEqual([org.connection_id, rows[1]!.connection_id].sort());
    expect(await read(p3)).toEqual([org.connection_id, rows[2]!.connection_id].sort());
    expect(await read(p4)).toEqual([org.connection_id]);
    expect(await read("p-ukjent")).toEqual([org.connection_id]);
  });

  it("medlemskapet endres (suspendert, utløpt, ikke startet, tilbakekalt) og kallet nektes UMIDDELBART mens raden fortsatt står som active; gjeninnsatt gir allow igjen", async () => {
    const t = await freshTenant();
    const p = await kit.member(t);
    const row = await delegatedRow(t, p);
    const g = gate();
    expect((await g.evaluate(mail(t, p))).kind).toBe("allow");
    for (const status of ["suspended", "revoked", "invited"]) {
      await kit.setMember(p, t, { status });
      expect(await g.evaluate(mail(t, p)), status).toEqual(DENY);
      await kit.setMember(p, t, { status: "active" });
      expect((await g.evaluate(mail(t, p))).kind, `back:${status}`).toBe("allow");
    }
    await kit.setMember(p, t, { validTo: "2020-01-01T00:00:00Z" });
    expect(await g.evaluate(mail(t, p))).toEqual(DENY);
    await kit.setMember(p, t, { validTo: null, validFrom: "2999-01-01T00:00:00Z" });
    expect(await g.evaluate(mail(t, p))).toEqual(DENY);
    await kit.setMember(p, t, { validFrom: null });
    expect((await g.evaluate(mail(t, p))).kind).toBe("allow");
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("active");
    const reasons = (await kit.auditRows(t, "connection.denied")).map((r) => r.reason);
    expect(new Set(reasons)).toEqual(new Set(["member_unusable"]));
  });

  it("organisasjonens livssyklus: suspended/offboarding/archived nekter alle klasser umiddelbart; active gir allow igjen", async () => {
    const t = await freshTenant();
    const p = await kit.member(t);
    await delegatedRow(t, p);
    const g = gate();
    for (const state of ["suspended", "offboarding", "archived", "delete_pending"]) {
      await kit.setOrgLifecycle(t, state);
      for (const cls of ["A", "B", "D"] as ConnectionActionClass[]) expect(await g.evaluate(mail(t, p, cls)), `${state}:${cls}`).toEqual(DENY);
    }
    await kit.setOrgLifecycle(t, "active");
    expect((await g.evaluate(mail(t, p))).kind).toBe("allow");
    const reasons = (await kit.auditRows(t, "connection.denied")).map((r) => r.reason);
    expect(new Set(reasons)).toEqual(new Set(["org_not_active"]));
  });

  it("en organisasjonseid (ikke-delegert) tilkobling styres IKKE av medlemskap: samme connector, andre moduser, samme tenant", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t, connector_id: "gmail" });
    expect(await gate().evaluate(mail(t, "p-anyone"))).toEqual({ kind: "allow", connection_ids: [row.connection_id] });
  });
});

describe("E: provider-verifisering sperrer kun AI-provider og delegert med persondata (§13.3)", () => {
  it("ai_provider med persondata: sperret til begge verifiseringer er godkjent; re-kjøring sperrer igjen; eierens fritak tillater; utløp sperrer igjen; en annen tenants godkjenning teller ikke", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE" });
    expect((await kit.providers.list(t, { provider: "openai" })).map((r) => r.status)).toEqual(["not_started", "not_started"]);
    const g = gate();
    expect(await g.evaluate(ai(t))).toEqual(DENY);
    expect((await kit.auditRows(t, "connection.denied")).at(-1)!.reason).toBe("provider_verification_blocked");
    // en annen tenants godkjenning hjelper ikke
    await kit.active({ tenant_id: B, mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE" });
    await kit.passProvider(B, "openai");
    expect((await kit.providers.list(B, { provider: "openai" })).map((r) => r.status)).toEqual(["passed", "passed"]);
    expect(await g.evaluate(ai(t))).toEqual(DENY);
    await kit.passProvider(t, "openai");
    expect(await g.evaluate(ai(t))).toEqual({ kind: "allow", connection_ids: [row.connection_id] });
    await kit.providers.rerun(t, "openai", "provider_changed", ACTOR);
    expect(await g.evaluate(ai(t))).toEqual(DENY);
    for (const r of await kit.providers.list(t, { provider: "openai" })) await kit.providers.waive(t, r.verification_id, ACTOR, "decision:owner-1", new Date(kit.clock.getTime() + 86_400_000));
    expect((await g.evaluate(ai(t))).kind).toBe("allow");
    const later = new Date(kit.clock.getTime() + 2 * 86_400_000);
    expect(await gate("enforce", { now: () => later }).evaluate(ai(t))).toEqual(DENY);
  });

  it("registreringen seedet radene (idempotent); data_class uten persondata (PUBLIC) er aldri sperret; organisasjonseid tilkobling leser ingen provider-rader", async () => {
    const t = await freshTenant();
    await kit.active({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "PUBLIC_OR_LOW_SENSITIVITY", account_label: "pub_one" });
    expect(await kit.providers.list(t, { provider: "openai" })).toHaveLength(0);
    expect((await gate().evaluate(ai(t))).kind).toBe("allow");
    await kit.register({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE", account_label: "priv_one" });
    await kit.register({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "SECRET_RESTRICTED", account_label: "priv_two" });
    expect(await kit.providers.list(t, { provider: "openai" })).toHaveLength(2);
    const t2 = await freshTenant();
    await kit.active({ tenant_id: t2 });
    const before = queries;
    await gate().evaluate(slack(t2));
    expect(queries - before).toBe(1);
  });

  it("en provider-rad som ikke lar seg tolke er en SPERRE (fail closed, ikke fail open): selv om den ANDRE raden er godkjent, og også når begge er ødelagt", async () => {
    const t = await freshTenant();
    await kit.active({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE" });
    await kit.passProvider(t, "openai");
    expect((await gate().evaluate(ai(t))).kind).toBe("allow");
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET status_changed_at = 'infinity' WHERE tenant_id = $1 AND kind = 'legal'", [t]), true);
    expect(await gate().evaluate(ai(t))).toEqual(DENY);
    expect((await kit.auditRows(t, "connection.denied")).at(-1)!.reason).toBe("provider_verification_blocked");
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET status_changed_at = 'infinity' WHERE tenant_id = $1", [t]), true);
    expect(await gate().evaluate(ai(t))).toEqual(DENY);
    // en annen providers rader i samme tenant er uberørt
    await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: await kit.member(t), data_class: "PRIVATE" });
    expect(await kit.providers.blocks(t, "gmail", "delegated_person_data")).toEqual({ blocked: true, reason: "not_started" });
  });

  it("delegert med persondata: sperret av delegated_person_data (juridisk/teknisk) selv om medlemskapet er i orden", async () => {
    const t = await freshTenant();
    const p = await kit.member(t);
    await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: p, data_class: "PRIVATE" });
    expect(await gate().evaluate(mail(t, p))).toEqual(DENY);
    await kit.passProvider(t, "gmail");
    expect((await gate().evaluate(mail(t, p))).kind).toBe("allow");
  });
});

describe("F: feil og ugyldige rader mot ekte database", () => {
  it("databasen er utilgjengelig: enforce nekter og reviderer gate_unavailable (revisjon via en annen pool), observe er legacy", async () => {
    const t = await freshTenant();
    const dead = new pg.Pool({ host: "127.0.0.1", port: 1, database: "none", user: "none", password: "none", max: 1, connectionTimeoutMillis: 500 });
    dead.on("error", () => undefined);
    try {
      const broken = new PgConnectionReader(dead);
      expect(await gate("enforce", { reader: broken }).evaluate(slack(t))).toEqual(DENY);
      expect((await kit.auditRows(t, "connection.denied")).at(-1)!.reason).toBe("gate_unavailable");
      expect(await gate("observe", { reader: broken }).evaluate(slack(t))).toEqual({ kind: "legacy" });
      expect((await kit.auditRows(t, "connection.would_deny")).at(-1)!.reason).toBe("gate_unavailable");
    } finally {
      await dead.end();
    }
  });

  it("en rad som ikke lar seg tolke er utilgjengelig (row_invalid) og meldt; en annen lesbar og tilgjengelig rad for samme connector slår den (A3)", async () => {
    const t = await freshTenant();
    const bad = await kit.active({ tenant_id: t });
    await kit.poison(bad.connection_id, "created_at = 'infinity'");
    invalid.length = 0;
    expect(await gate().evaluate(slack(t))).toEqual(DENY);
    expect((await kit.auditRows(t, "connection.denied")).at(-1)!.reason).toBe("row_invalid");
    expect(invalid).toEqual([{ connection_id: bad.connection_id, kind: "row_invalid", columns: [] }]);
    const good = await kit.active({ tenant_id: t });
    expect(await gate().evaluate(slack(t))).toEqual({ kind: "allow", connection_ids: [good.connection_id] });
  });

  it("runtime-rollen kan ikke endre registeret via porten eller leseren (kun SELECT): en direkte skriving feiler", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const client = await kit.db.app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [t]);
      await expect(client.query("UPDATE service_connections SET status = 'revoked' WHERE connection_id = $1", [row.connection_id])).rejects.toThrow(/permission denied/);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect((await kit.registry.get(t, row.connection_id))!.status).toBe("active");
  });
});
