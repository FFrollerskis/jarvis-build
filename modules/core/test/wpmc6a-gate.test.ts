import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import type { ConnectionActionClass, ConnectionCandidate, ConnectionRow, ConnectionStatus } from "@jarvis/contracts";
import { ConnectionAccessGate, ConnectionGateConfigError, type ConnectionGateOutcome, type ConnectionGateRequest } from "../src/index.ts";
import { FakeConnectionReader, MemoryConnectionAuditSink, RecordingConnectionSignalSink, connectionRow, providerRow, testCatalog } from "./support/connections-fakes.ts";

/**
 * WP-MC6a (K4, K6): `ConnectionAccessGate` UTEN database (en fake-leser): hvilke connectorer et kall treffer, at uregistrert = den eldre stien UENDRET (ingen databaselesing), at `observe` aldri endrer atferd, at `enforce` gir den ENE klientkoden, at revisjon og signaler
 * bærer kun faste koder, at en intern feil er `deny` i enforce og `legacy` i observe, og at revisjon/signal aldri kan endre en avgjørelse. Mot ekte Postgres (RLS, medlemskap, organisasjon, provider-rader): `wpmc6a-gate-db.test.ts`.
 */
const TENANT = "tenant-a";
const PERSON = "p-1";
const catalog = testCatalog();

interface Rig {
  gate: ConnectionAccessGate;
  reader: FakeConnectionReader;
  audit: MemoryConnectionAuditSink;
  signals: RecordingConnectionSignalSink;
}

function rig(mode: "observe" | "enforce" = "enforce", extra: { timeoutMs?: number; audit?: MemoryConnectionAuditSink; signals?: RecordingConnectionSignalSink; now?: () => Date; environment?: "prod" | "staging" } = {}): Rig {
  const reader = new FakeConnectionReader();
  const audit = extra.audit ?? new MemoryConnectionAuditSink();
  const signals = extra.signals ?? new RecordingConnectionSignalSink();
  const gate = new ConnectionAccessGate({
    mode, environment: extra.environment ?? "prod", catalog, reader, audit, signals, ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}), ...(extra.now !== undefined ? { now: extra.now } : {})
  });
  return { gate, reader, audit, signals };
}

const req = (over: Partial<ConnectionGateRequest> = {}): ConnectionGateRequest => ({
  tenant_id: TENANT, person_id: PERSON, tool_id: "slack", action: "send_message", action_class: "B", credential_ref: "JARVIS_SLACK_BOT_TOKEN", ...over
});

const DENY: ConnectionGateOutcome = { kind: "deny", reason: "connection_unavailable" };

describe("A: konfigurasjon og form", () => {
  it("ukjent modus eller miljø avvises med fast kode (aldri en stille standard)", () => {
    const base = { catalog, reader: new FakeConnectionReader(), audit: new MemoryConnectionAuditSink(), signals: new RecordingConnectionSignalSink() };
    for (const mode of ["off", "Enforce", "", "true", undefined, null, 1]) {
      expect(() => new ConnectionAccessGate({ ...base, mode: mode as never, environment: "prod" }), String(mode)).toThrow(ConnectionGateConfigError);
    }
    for (const environment of ["production", "Prod", "", undefined, null, "dev "]) {
      expect(() => new ConnectionAccessGate({ ...base, mode: "enforce", environment: environment as never }), String(environment)).toThrow(ConnectionGateConfigError);
    }
    try {
      new ConnectionAccessGate({ ...base, mode: "x" as never, environment: "prod" });
    } catch (e) {
      expect((e as ConnectionGateConfigError).code).toBe("mode_invalid");
      expect((e as Error).message).toBe("connection_gate_config_invalid: mode_invalid");
    }
  });

  it("porten bærer ingen leser/pool: JSON, inspect og nøkler viser kun navn, modus og miljø", () => {
    const { gate } = rig("observe", { environment: "staging" });
    expect(JSON.parse(JSON.stringify(gate))).toEqual({ name: "connection-access-gate", mode: "observe", environment: "staging" });
    expect(inspect(gate, { depth: 5, showHidden: true })).toBe("ConnectionAccessGate<observe/staging>");
    expect(Object.keys(gate).sort()).toEqual(["environment", "mode", "now", "timeoutMs"]);
    expect(JSON.stringify(Object.getOwnPropertyNames(gate))).not.toMatch(/reader|audit|signals|catalog/);
  });
});

describe("B: uregistrert er den eldre stien UENDRET", () => {
  it("intern markør, ukjent ref og ukjent verktøy treffer ingen connector: legacy uten databaselesing, uten revisjon og uten signal", async () => {
    for (const mode of ["enforce", "observe"] as const) {
      const r = rig(mode);
      for (const call of [
        req({ credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN" }), req({ credential_ref: "JARVIS_NOT_IN_CATALOG", tool_id: "no_such_tool" }), req({ credential_ref: "", tool_id: "" }), req({ credential_ref: "JARVIS_SLACK_BOT_TOKEN".toLowerCase(), tool_id: "x" })
      ]) {
        expect(await r.gate.evaluate(call), `${mode}:${call.credential_ref}`).toEqual({ kind: "legacy" });
      }
      expect(r.reader.candidateQueries).toHaveLength(0);
      expect(r.reader.providerQueries).toHaveLength(0);
      expect(r.audit.entries).toHaveLength(0);
      expect(r.signals.signals).toHaveLength(0);
    }
  });

  it("katalogen treffer, men ingen registrert rad: legacy (ingen revisjon), og leseren ble spurt med riktig tenant, miljø, connectorer og person", async () => {
    const r = rig("enforce", { environment: "staging" });
    expect(await r.gate.evaluate(req())).toEqual({ kind: "legacy" });
    expect(r.reader.candidateQueries).toEqual([{ tenant_id: TENANT, environment: "staging", connector_ids: ["slack"], person_id: PERSON }]);
    expect(r.audit.entries).toHaveLength(0);
    expect(r.signals.signals).toHaveLength(0);
  });

  it("delt ref: verktøyet skiller kalender fra disk; ukjent verktøy på en delt ref gir begge (fail closed), sortert; ukjent ref faller tilbake på verktøyet", async () => {
    const r = rig();
    await r.gate.evaluate(req({ credential_ref: "JARVIS_GOOGLE_TOKEN", tool_id: "calendar" }));
    await r.gate.evaluate(req({ credential_ref: "JARVIS_GOOGLE_TOKEN", tool_id: "drive" }));
    await r.gate.evaluate(req({ credential_ref: "JARVIS_GOOGLE_TOKEN", tool_id: "something_else" }));
    await r.gate.evaluate(req({ credential_ref: "JARVIS_UNKNOWN_REF", tool_id: "email" }));
    await r.gate.evaluate(req({ credential_ref: "JARVIS_SLACK_BOT_TOKEN", tool_id: "whatever" }));
    expect(r.reader.candidateQueries.map((q) => q.connector_ids)).toEqual([["google_calendar"], ["google_drive"], ["google_calendar", "google_drive"], ["gmail"], ["slack"]]);
  });
});

describe("C: enforce og observe", () => {
  const STOPPED = ["suspended", "revoked", "retired"] as const satisfies readonly ConnectionStatus[];

  it.each(STOPPED)("%s: enforce nekter med ÉN klientkode og reviderer connection.denied; observe returnerer legacy og reviderer connection.would_deny", async (status) => {
    const code = { suspended: "connection_suspended", revoked: "connection_revoked", retired: "connection_retired" }[status];
    const e = rig("enforce");
    const row = connectionRow({ status });
    e.reader.put(row);
    expect(await e.gate.evaluate(req({ correlation: { task_id: "task-1", trace_id: "trace-1", policy_decision_id: "pd-1" }, session_id: "s-1", device_id: "d-1" }))).toEqual(DENY);
    expect(e.audit.entries).toHaveLength(1);
    const entry = e.audit.entries[0]!;
    expect(entry.subject).toEqual({ tenant_id: TENANT, person_id: PERSON, session_id: "s-1", device_id: "d-1" });
    expect(entry.entry).toMatchObject({ type: "connection.denied", decision: "DENY", reason: code, tool_id: "slack", action: "send_message", task_id: "task-1", trace_id: "trace-1" });
    expect(entry.entry.payload).toEqual({
      mode: "enforce", code, environment: "prod", tool_id: "slack", action: "send_message", action_class: "B", connection_id: row.connection_id, connector_ids: ["slack"], policy_decision_id: "pd-1"
    });
    expect(e.signals.signals).toEqual([expect.objectContaining({ kind: "denied", tenant_id: TENANT, code, connection_id: row.connection_id, environment: "prod", correlation: "task-1" })]);

    const o = rig("observe");
    o.reader.put(row);
    expect(await o.gate.evaluate(req())).toEqual({ kind: "legacy" });
    expect(o.audit.entries).toHaveLength(1);
    expect(o.audit.entries[0]!.entry).toMatchObject({ type: "connection.would_deny", decision: "ALLOW", reason: code });
    expect(o.audit.entries[0]!.entry.payload).toMatchObject({ mode: "observe", code, would_deny: true });
    expect(o.signals.signals).toEqual([expect.objectContaining({ kind: "would_deny", code })]);
  });

  it("aktiv og degradert er tillatt (degradert er en måling, aldri en sperre: D-41), med sorterte connection_id-er; ingen revisjon, ingen signal", async () => {
    for (const mode of ["enforce", "observe"] as const) {
      const r = rig(mode);
      const a = connectionRow({ status: "active", account_label: "a_one" });
      const b = connectionRow({ status: "degraded", account_label: "a_two" });
      r.reader.put(b, a);
      const out = await r.gate.evaluate(req());
      expect(out, mode).toEqual({ kind: "allow", connection_ids: [a.connection_id, b.connection_id].sort() });
      expect(r.audit.entries).toHaveLength(0);
      expect(r.signals.signals).toHaveLength(0);
    }
  });

  it("pending tillater kun klasse A (proben som verifiserer den); B, C og D nektes med connection_pending_write", async () => {
    for (const cls of ["A", "B", "C", "D"] as ConnectionActionClass[]) {
      const r = rig();
      r.reader.put(connectionRow({ status: "pending", verification_status: "unverified", secret_ref_id: null }));
      const out = await r.gate.evaluate(req({ action_class: cls }));
      if (cls === "A") expect(out.kind, cls).toBe("allow");
      else {
        expect(out, cls).toEqual(DENY);
        expect(r.audit.entries[0]!.entry.reason).toBe("connection_pending_write");
        expect(r.audit.entries[0]!.entry.payload["action_class"]).toBe(cls);
      }
    }
  });

  it("flere rader: en stoppet (tilbakekalt/suspendert) rad nekter selv om en annen er tilgjengelig (deny-wins, F1), en AVVIKLET rad stopper ikke (A10); ellers den mest alvorlige koden (revoked > retired > suspended), og ved likhet den laveste id", async () => {
    const r = rig();
    const dead = connectionRow({ status: "revoked" });
    const live = connectionRow({ status: "active" });
    r.reader.put(dead, live);
    expect(await r.gate.evaluate(req())).toEqual(DENY);
    expect(r.audit.entries[0]!.entry.reason).toBe("connection_revoked");
    expect(r.audit.entries[0]!.entry.payload["connection_id"]).toBe(dead.connection_id);
    const old = rig();
    old.reader.put(connectionRow({ status: "retired" }), live);
    expect(await old.gate.evaluate(req())).toEqual({ kind: "allow", connection_ids: [live.connection_id] });
    expect(old.audit.entries).toHaveLength(0);

    const r2 = rig();
    const suspended = connectionRow({ status: "suspended" });
    const revoked = connectionRow({ status: "revoked" });
    const retired = connectionRow({ status: "retired" });
    r2.reader.put(suspended, retired, revoked);
    expect(await r2.gate.evaluate(req())).toEqual(DENY);
    expect(r2.audit.entries[0]!.entry.reason).toBe("connection_revoked");
    expect(r2.audit.entries[0]!.entry.payload["connection_id"]).toBe(revoked.connection_id);

    const r3 = rig();
    const s1 = connectionRow({ status: "suspended" });
    const s2 = connectionRow({ status: "suspended" });
    r3.reader.put(s2, s1);
    await r3.gate.evaluate(req());
    expect(r3.audit.entries[0]!.entry.payload["connection_id"]).toBe([s1.connection_id, s2.connection_id].sort()[0]);
  });

  it("restricted_finance svekkes aldri og skjerpes ikke av porten: aktiv tillater alle klasser (Finance Gateway og klasse D kjører uendret rundt den), tilbakekalt nekter alle", async () => {
    const stripeCall = (cls: ConnectionActionClass): ConnectionGateRequest => req({ tool_id: "finance_stripe", credential_ref: "JARVIS_STRIPE_SECRET_KEY", action: "refund", action_class: cls });
    const live = rig();
    live.reader.put(connectionRow({ mode: "restricted_finance", connector_id: "stripe", data_class: "SECRET_RESTRICTED", status: "active" }));
    for (const cls of ["A", "B", "C", "D"] as ConnectionActionClass[]) expect((await live.gate.evaluate(stripeCall(cls))).kind, cls).toBe("allow");
    const dead = rig();
    dead.reader.put(connectionRow({ mode: "restricted_finance", connector_id: "stripe", data_class: "SECRET_RESTRICTED", status: "revoked" }));
    for (const cls of ["A", "B", "C", "D"] as ConnectionActionClass[]) expect(await dead.gate.evaluate(stripeCall(cls)), cls).toEqual(DENY);
  });

  it("avslagene er alle ÉN og samme klientkode: ingen orakel for status, delegasjon eller verifisering (og utfallsobjektene er frosne)", async () => {
    const outcomes = new Set<string>();
    for (const status of ["suspended", "revoked", "retired"] as ConnectionStatus[]) {
      const r = rig();
      r.reader.put(connectionRow({ status }));
      const out = await r.gate.evaluate(req());
      outcomes.add(JSON.stringify(out));
      expect(Object.isFrozen(out)).toBe(true);
    }
    const r = rig();
    r.reader.candidatesResult = { candidates: [], invalid: 2 };
    outcomes.add(JSON.stringify(await r.gate.evaluate(req())));
    expect([...outcomes]).toEqual([JSON.stringify(DENY)]);
    const legacy = await rig().gate.evaluate(req());
    expect(Object.isFrozen(legacy)).toBe(true);
  });
});

describe("D: delegerte tilkoblinger", () => {
  const delegated = (person: string, over: Partial<ConnectionRow> = {}): ConnectionRow =>
    connectionRow({ mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PUBLIC_OR_LOW_SENSITIVITY", ...over });
  const mail = (over: Partial<ConnectionGateRequest> = {}): ConnectionGateRequest => req({ tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN", ...over });

  it("en delegert rad styrer kun sin egen person: en annen persons kall er legacy (raden er ikke anvendbar)", async () => {
    const r = rig();
    r.reader.put({ row: delegated("p-other"), facts: { member_usable: true, org_lifecycle_state: "active" } });
    expect(await r.gate.evaluate(mail())).toEqual({ kind: "legacy" });
    expect(r.audit.entries).toHaveLength(0);
  });

  it("egen person: brukbart medlem og aktiv organisasjon (eller ikke org-styrt) tillater alle klasser; ubrukbart medlem, ikke-aktiv organisasjon og manglende fakta nekter alle klasser", async () => {
    const row = delegated(PERSON);
    for (const cls of ["A", "B", "C", "D"] as ConnectionActionClass[]) {
      const ok = rig();
      ok.reader.put({ row, facts: { member_usable: true, org_lifecycle_state: "active" } });
      expect((await ok.gate.evaluate(mail({ action_class: cls }))).kind, cls).toBe("allow");
      const free = rig();
      free.reader.put({ row, facts: { member_usable: true, org_lifecycle_state: null } });
      expect((await free.gate.evaluate(mail({ action_class: cls }))).kind, cls).toBe("allow");

      const cases: Array<[string, { member_usable: boolean; org_lifecycle_state: string | null } | null | undefined, string]> = [
        ["member", { member_usable: false, org_lifecycle_state: "active" }, "member_unusable"],
        ["suspended org", { member_usable: true, org_lifecycle_state: "suspended" }, "org_not_active"],
        ["offboarding org", { member_usable: true, org_lifecycle_state: "offboarding" }, "org_not_active"],
        ["deleted org", { member_usable: true, org_lifecycle_state: "deleted" }, "org_not_active"],
        ["null facts", null, "member_unusable"],
        ["undefined facts", undefined, "member_unusable"]
      ];
      for (const [name, facts, code] of cases) {
        const bad = rig();
        bad.reader.put({ row, facts });
        expect(await bad.gate.evaluate(mail({ action_class: cls })), `${name}:${cls}`).toEqual(DENY);
        expect(bad.audit.entries[0]!.entry.reason, `${name}:${cls}`).toBe(code);
      }
    }
  });
});

describe("E: provider-verifisering (K6, §13.3)", () => {
  const aiRow = (over: Partial<ConnectionRow> = {}): ConnectionRow =>
    connectionRow({ mode: "ai_provider", connector_id: "openai", secret_ref_id: null, data_class: "PRIVATE", ...over });
  const aiCall = (): ConnectionGateRequest => req({ tool_id: "openai_images", credential_ref: "OPENAI_API_KEY", action: "generate" });

  it("provider-rader leses KUN for ai_provider/delegert med persondata (ellers ingen ekstra spørring)", async () => {
    const org = rig();
    org.reader.put(connectionRow({ status: "active" }));
    await org.gate.evaluate(req());
    expect(org.reader.providerQueries).toHaveLength(0);

    const pub = rig();
    pub.reader.put(aiRow({ data_class: "PUBLIC_OR_LOW_SENSITIVITY" }));
    expect((await pub.gate.evaluate(aiCall())).kind).toBe("allow");
    expect(pub.reader.providerQueries).toHaveLength(0);

    const priv = rig();
    priv.reader.put(aiRow());
    priv.reader.providerResult = [providerRow({ kind: "legal" }), providerRow({ kind: "technical" })];
    expect((await priv.gate.evaluate(aiCall())).kind).toBe("allow");
    expect(priv.reader.providerQueries).toEqual([{ tenant_id: TENANT, providers: ["openai"] }]);
  });

  it("ingen rader, ikke godkjent eller utløpt sperrer funksjonen; godkjent/fritatt tillater; en verifisering sperrer kun det den oppgir i blocks", async () => {
    const check = async (rows: ReturnType<typeof providerRow>[], now?: Date): Promise<string> => {
      const r = rig("enforce", now !== undefined ? { now: () => now } : {});
      r.reader.put(aiRow());
      r.reader.providerResult = rows;
      const out = await r.gate.evaluate(aiCall());
      return out.kind === "allow" ? "allow" : (r.audit.entries[0]!.entry.reason ?? "?");
    };
    expect(await check([])).toBe("provider_verification_blocked");
    expect(await check([providerRow({ status: "not_started" })])).toBe("provider_verification_blocked");
    expect(await check([providerRow({ status: "pending" })])).toBe("provider_verification_blocked");
    expect(await check([providerRow({ status: "failed" })])).toBe("provider_verification_blocked");
    expect(await check([providerRow({ status: "expired" })])).toBe("provider_verification_blocked");
    expect(await check([providerRow({ status: "passed" }), providerRow({ kind: "technical", status: "pending" })])).toBe("provider_verification_blocked");
    expect(await check([providerRow({ status: "passed" }), providerRow({ kind: "technical", status: "waived" })])).toBe("allow");
    expect(await check([providerRow({ status: "passed", expires_at: "2026-12-05T00:00:00.000Z" })], new Date("2026-12-10T00:00:00Z"))).toBe("provider_verification_blocked");
    expect(await check([providerRow({ status: "passed", expires_at: "2027-12-05T00:00:00.000Z" })], new Date("2026-12-10T00:00:00Z"))).toBe("allow");
    // kun den funksjonen raden oppgir: en rad som kun sperrer delegert persondata gjelder ikke AI-utsending
    expect(await check([providerRow({ status: "pending", blocks: ["delegated_person_data"] })])).toBe("allow");
    // en annen tenants rad teller ikke
    expect(await check([providerRow({ status: "passed", tenant_id: "tenant-b" })])).toBe("provider_verification_blocked");
  });

  it("en delegert tilkobling med persondata sperres av delegated_person_data for connectorens provider", async () => {
    const r = rig();
    r.reader.put({ row: connectionRow({ mode: "delegated_user", connector_id: "gmail", delegated_person_id: PERSON, data_class: "BUSINESS_CONFIDENTIAL", status: "active" }), facts: { member_usable: true, org_lifecycle_state: "active" } });
    r.reader.providerResult = [providerRow({ provider: "gmail", blocks: ["ai_data_egress"], status: "pending" })];
    expect((await r.gate.evaluate(req({ tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN" }))).kind).toBe("allow");
    r.reader.providerResult = [providerRow({ provider: "gmail", blocks: ["delegated_person_data"], status: "pending" })];
    expect(await r.gate.evaluate(req({ tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN" }))).toEqual(DENY);
    expect(r.audit.entries.at(-1)!.entry.reason).toBe("provider_verification_blocked");
  });
});

describe("F: feil, tidsavbrudd og ugyldige rader", () => {
  it("leseren kaster: enforce nekter (gate_unavailable), observe er legacy; begge reviderer, ingen kast ut av porten", async () => {
    for (const mode of ["enforce", "observe"] as const) {
      const r = rig(mode);
      r.reader.failCandidates = true;
      const out = await r.gate.evaluate(req());
      expect(out, mode).toEqual(mode === "enforce" ? DENY : { kind: "legacy" });
      expect(r.audit.entries[0]!.entry).toMatchObject({ type: mode === "enforce" ? "connection.denied" : "connection.would_deny", reason: "gate_unavailable" });
      expect(r.audit.entries[0]!.entry.payload["connection_id"]).toBeUndefined();
    }
  });

  it("provider-oppslaget kaster: samme (fail closed i enforce)", async () => {
    const r = rig();
    r.reader.put(connectionRow({ mode: "ai_provider", connector_id: "openai", secret_ref_id: null, data_class: "PRIVATE" }));
    r.reader.failProviders = true;
    expect(await r.gate.evaluate(req({ tool_id: "openai_images", credential_ref: "OPENAI_API_KEY" }))).toEqual(DENY);
    expect(r.audit.entries[0]!.entry.reason).toBe("gate_unavailable");
  });

  it("et oppslag som henger gir tidsavbrudd: enforce nekter, observe er legacy; tiden er bundet av timeoutMs", async () => {
    for (const mode of ["enforce", "observe"] as const) {
      const r = rig(mode, { timeoutMs: 40 });
      r.reader.hangCandidates = true;
      const started = Date.now();
      const out = await r.gate.evaluate(req());
      expect(Date.now() - started).toBeLessThan(2000);
      expect(out, mode).toEqual(mode === "enforce" ? DENY : { kind: "legacy" });
      expect(r.audit.entries[0]!.entry.reason).toBe("gate_unavailable");
    }
  });

  it("provider-oppslaget (den ANDRE lesingen) som henger har SAMME tidsgrense: enforce nekter, observe er legacy, for begge radtyper som utløser lesingen (fiksrunde 2, F9, delta A G14)", async () => {
    const shapes: Array<{ name: string; candidate: ConnectionCandidate; call: Partial<ConnectionGateRequest> }> = [
      {
        name: "ai_provider med persondata",
        candidate: { row: connectionRow({ mode: "ai_provider", connector_id: "openai", secret_ref_id: null, data_class: "PRIVATE" }), facts: null },
        call: { tool_id: "openai_images", credential_ref: "OPENAI_API_KEY" }
      },
      {
        name: "delegated_user med persondata",
        candidate: {
          row: connectionRow({ mode: "delegated_user", connector_id: "gmail", delegated_person_id: PERSON, data_class: "PRIVATE", status: "active" }),
          facts: { member_usable: true, org_lifecycle_state: "active", member_status: "active" }
        },
        call: { tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN" }
      }
    ];
    for (const shape of shapes) {
      for (const mode of ["enforce", "observe"] as const) {
        const r = rig(mode, { timeoutMs: 40 });
        r.reader.put(shape.candidate);
        r.reader.hangProviders = true;
        const started = Date.now();
        const out = await r.gate.evaluate(req(shape.call));
        expect(Date.now() - started, `${shape.name} ${mode}`).toBeLessThan(2000);
        expect(out, `${shape.name} ${mode}`).toEqual(mode === "enforce" ? DENY : { kind: "legacy" });
        // beviset på at det var den andre lesingen som hang (ikke kandidatlesingen): den første ble utført og den andre forsøkt nøyaktig én gang
        expect(r.reader.candidateQueries, `${shape.name} ${mode}`).toHaveLength(1);
        expect(r.reader.providerQueries, `${shape.name} ${mode}`).toHaveLength(1);
        expect(r.audit.entries[0]!.entry.reason, `${shape.name} ${mode}`).toBe("gate_unavailable");
      }
    }
  });

  it("rader som ikke lot seg tolke er utilgjengelige (row_invalid) i enforce og meldt i observe; kun ugyldige rader er IKKE legacy", async () => {
    const e = rig();
    e.reader.candidatesResult = { candidates: [], invalid: 1 };
    expect(await e.gate.evaluate(req())).toEqual(DENY);
    expect(e.audit.entries[0]!.entry.reason).toBe("row_invalid");
    const o = rig("observe");
    o.reader.candidatesResult = { candidates: [], invalid: 3 };
    expect(await o.gate.evaluate(req())).toEqual({ kind: "legacy" });
    expect(o.audit.entries[0]!.entry).toMatchObject({ type: "connection.would_deny", reason: "row_invalid" });
    // en lesbar, tilgjengelig rad slår en ugyldig (en annen rad er fortsatt tilgjengelig)
    const mixed = rig();
    const live = connectionRow({ status: "active" });
    mixed.reader.candidatesResult = { candidates: [{ row: live, facts: null }], invalid: 1 };
    expect(await mixed.gate.evaluate(req())).toEqual({ kind: "allow", connection_ids: [live.connection_id] });
  });

  it("revisjon og signal er best effort: en revisjon som kaster eller henger, og et signal som kaster, kan aldri endre avgjørelsen", async () => {
    for (const audit of [new MemoryConnectionAuditSink({ throwOnRecord: true }), new MemoryConnectionAuditSink({ hang: true })]) {
      const r = rig("enforce", { audit, timeoutMs: 40 });
      r.reader.put(connectionRow({ status: "revoked" }));
      expect(await r.gate.evaluate(req())).toEqual(DENY);
    }
    const r2 = rig("enforce", { signals: new RecordingConnectionSignalSink({ throwOnEmit: true }) });
    r2.reader.put(connectionRow({ status: "revoked" }));
    expect(await r2.gate.evaluate(req())).toEqual(DENY);
    expect(r2.audit.entries).toHaveLength(1);
    const r3 = rig("observe", { audit: new MemoryConnectionAuditSink({ throwOnRecord: true }), signals: new RecordingConnectionSignalSink({ throwOnEmit: true }) });
    r3.reader.put(connectionRow({ status: "revoked" }));
    expect(await r3.gate.evaluate(req())).toEqual({ kind: "legacy" });
  });
});

describe("G: revisjon og signal bærer kun faste koder", () => {
  it("nyttelasten har faste nøkler og ingen verdi, label, omfang, person-id fra raden eller leverandørtekst; korrelasjon i signalet kun når den har gyldig form", async () => {
    const r = rig();
    const row = connectionRow({ status: "revoked", account_label: "support_inbox", scopes: ["mail.read", "mail.send"], created_by: "person:owner-1" });
    r.reader.put(row);
    await r.gate.evaluate(req({ correlation: { task_id: "task with space!" } }));
    const text = JSON.stringify(r.audit.entries) + JSON.stringify(r.signals.signals);
    for (const forbidden of ["support_inbox", "mail.read", "mail.send", "owner-1", "JARVIS_SLACK_BOT_TOKEN", row.secret_ref_id ?? "?"]) expect(text, forbidden).not.toContain(forbidden);
    expect(r.signals.signals[0]!.correlation).toBeUndefined();
    expect(Object.keys(r.audit.entries[0]!.entry.payload).sort()).toEqual(["action", "action_class", "code", "connection_id", "connector_ids", "environment", "mode", "tool_id"]);
  });

  it("forespørselen muteres aldri, og porten er tilstandsløs: 40 parallelle kall gir identiske svar", async () => {
    const r = rig();
    const live = connectionRow({ status: "active" });
    r.reader.put(live);
    const request = Object.freeze({ ...req({ correlation: Object.freeze({ task_id: "t-1" }) }) });
    const results = await Promise.all(Array.from({ length: 40 }, () => r.gate.evaluate(request)));
    expect(new Set(results.map((o) => JSON.stringify(o)))).toEqual(new Set([JSON.stringify({ kind: "allow", connection_ids: [live.connection_id] })]));
    expect(request.tool_id).toBe("slack");
  });

  it("revisjonen skriver tenant og person fra den AUTENTISERTE konteksten (forespørselen), aldri fra raden", async () => {
    const r = rig();
    r.reader.put(connectionRow({ status: "revoked", tenant_id: "tenant-zzz", delegated_person_id: null }));
    await r.gate.evaluate(req({ tenant_id: "tenant-a", person_id: "p-real" }));
    expect(r.audit.entries[0]!.subject).toEqual({ tenant_id: "tenant-a", person_id: "p-real" });
    expect(r.signals.signals[0]!.tenant_id).toBe("tenant-a");
  });
});
