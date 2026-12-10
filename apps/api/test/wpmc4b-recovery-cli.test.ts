import { describe, expect, it } from "vitest";
import { RecoveryCliUsageError, parseRecoveryCliArgs, runRecoveryCli, type RecoveryCliContext } from "../src/recovery-cli.ts";

/**
 * WP-MC4b K5/K6/K7: eier-CLI-en for recovery og succession (`recovery-cli.ts`), mot stub-tjenester (tjenestene selv er DB-testet i @jarvis/core). Beviser: streng argumentparsing (ukjente flagg, duplikater, mønstre), DRY-RUN uten `--confirm <tenant>`, at bekreftelsen må være NØYAKTIG
 * tenant-id-en, at hver kommando kaller riktig tjeneste med riktige verdier, at en avvisning gir exit 3, at utskriften er trygg for terminalen (`terminalSafe`) og at hemmeligheter aldri skrives (billetten KUN ved fullføring, aldri kontaktverdier).
 */
const TENANT = "tenant-eksempel";
const RECOVERY = "rec-00000000-0000-4000-8000-000000000001";
const CONTACT = "rcn-00000000-0000-4000-8000-000000000002";

interface Calls { name: string; args: unknown[] }

function harness(over: Partial<{ [K in "recovery" | "admin" | "succession" | "contacts"]: Record<string, unknown> }> = {}) {
  const calls: Calls[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const rec = (name: string, result: unknown) => (...args: unknown[]) => {
    calls.push({ name, args });
    return Promise.resolve(result);
  };
  const ctx = {
    adminPool: { query: (sql: string) => { calls.push({ name: "query", args: [sql] }); return Promise.resolve({ rows: [] }); } },
    recovery: { requestAndAdvance: rec("requestAndAdvance", { ok: true, recovery_id: RECOVERY, kind: "lost_device", state: "cooling_off" }), tick: rec("tick", {}), ...(over.recovery ?? {}) },
    admin: {
      recordApproval: rec("recordApproval", { ok: true, decision: "approve", state: "approved", approvals: 2 }), operatorDecision: rec("operatorDecision", { ok: true, state: "approved" }), cancelByOwner: rec("cancelByOwner", { ok: true }),
      complete: rec("complete", { ok: true, action: "issue_enrollment_ticket", ticket: { secret: "enr_hemmelig", expires_at: new Date("2026-12-03T06:15:00Z") } }), ...(over.admin ?? {})
    },
    succession: {
      enableTenant: rec("enableTenant", { ok: true, changed: true }), disableTenant: rec("disableTenant", { ok: true, changed: true }), addCustodian: rec("addCustodian", { ok: true, changed: true }), removeCustodian: rec("removeCustodian", { ok: true, changed: true }),
      start: rec("start", { ok: true, recovery_id: RECOVERY, state: "cooling_off" }), complete: rec("scomplete", { ok: true, capabilities: ["audit_read"], beneficiaries: 2, days: 14 }), revokeCapabilities: rec("revoke", { ok: true, revoked: 2 }),
      simulate: rec("simulate", { ok: true, simulation: { ready: true, checks: [{ code: "tenant_enabled", ok: true }], timeline: [{ state: "requested", at_ms: Date.parse("2026-12-03T06:00:00Z") }], earliest_completion_ms: null, capabilities_expire_at_ms: null, expires_at_ms: null, facts: { tenant_enabled: true, subject_is_owner: true, custodians_active: 2, custodian_keys_distinct: 2, owners_total: 1, owners_notifiable: 1, platform_channel_ready: true } } }),
      activeCapabilities: rec("activeCapabilities", []), ...(over.succession ?? {})
    },
    contacts: { register: rec("register", { ok: true, contact_id: CONTACT, state: "pending_test" }), sendTest: rec("sendTest", { ok: true }), confirmTest: rec("confirmTest", { ok: true, state: "active" }), remove: rec("remove", { ok: true }), ...(over.contacts ?? {}) },
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    readStdin: () => Promise.resolve("{\"a\":1}"),
    readFile: (path: string) => (path === "/finnes" ? "{\"b\":2}" : (() => { throw new Error("nei"); })()),
    actor_ref: "person:eier-1"
  } as unknown as RecoveryCliContext;
  return { ctx, calls, out, err, text: () => [...out, ...err].join("\n") };
}
const callsOf = (calls: Calls[], name: string): Calls[] => calls.filter((c) => c.name === name);

describe("A: argumentparsing", () => {
  it("avviser ukjent kommando og flagg, duplikater, manglende verdi og verdier som ikke har riktig mønster", () => {
    const bad: string[][] = [
      [], ["slett"], ["status", "--ukjent", "x"], ["status", "--tenant"], ["status", "--tenant", "a", "--tenant", "b"], ["status", "positional"], ["request", "--tenant", TENANT], ["request", "--tenant", "T STOR", "--person", "p", "--kind", "lost_device"],
      ["request", "--tenant", TENANT, "--person", "p", "--kind", "succession"], ["approve", "--tenant", TENANT, "--recovery", "rec-ugyldig"], ["contact-add", "--tenant", TENANT, "--person", "p", "--kind", "email", "--secret-key", "RECOVERY_CONTACT_X"],
      ["contact-add", "--tenant", TENANT, "--person", "p", "--kind", "sms", "--secret-key", "ANNEN_NOKKEL"], ["contact-add", "--tenant", TENANT, "--person", "p", "--kind", "sms", "--secret-key", "RECOVERY_CONTACT_X", "--secret-path", "relativ"],
      ["succession-start", "--tenant", TENANT, "--subject", "p", "--trigger", "ferie", "--proof-kind", "custodian_attestation", "--proof-ref", "r1"], ["succession-start", "--tenant", TENANT, "--subject", "p", "--trigger", "owner_unreachable", "--proof-kind", "vibes", "--proof-ref", "r1"],
      ["succession-start", "--tenant", TENANT, "--subject", "p", "--trigger", "owner_unreachable", "--proof-kind", "custodian_attestation", "--proof-ref", "x".repeat(65)], ["succession-complete", "--tenant", TENANT, "--recovery", RECOVERY, "--capabilities", "a", "--days", "tre"],
      ["succession-simulate", "--tenant", TENANT, "--subject", "p", "--now", "ikke-en-dato"], ["complete", "--tenant", TENANT, "--recovery", RECOVERY, "--device-kind", "toaster"], ["approve-signed", "--tenant", TENANT, "--recovery", RECOVERY],
      ["approve-signed", "--tenant", TENANT, "--recovery", RECOVERY, "--stdin", "--file", "/finnes"]
    ];
    for (const argv of bad) expect(() => parseRecoveryCliArgs(argv), argv.join(" ")).toThrow(RecoveryCliUsageError);
    expect(parseRecoveryCliArgs(["status"]).flags).toEqual({});
    expect(parseRecoveryCliArgs(["approve-signed", "--tenant", TENANT, "--recovery", RECOVERY, "--stdin"]).stdin).toBe(true);
  });

  it("bruksfeil gir exit 2 med brukshjelp (uten å kalle noen tjeneste)", async () => {
    const h = harness();
    expect(await runRecoveryCli(["slett"], h.ctx)).toBe(2);
    expect(await runRecoveryCli(["request", "--tenant", TENANT], h.ctx)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.err.join("\n")).toContain("bruk:");
  });
});

describe("B: dry-run og bekreftelse", () => {
  it("hver skrivende kommando er en DRY-RUN uten --confirm, og feil bekreftelse gir exit 2: ingen tjeneste kalles i noen av tilfellene", async () => {
    const writes: string[][] = [
      ["request", "--tenant", TENANT, "--person", "p1", "--kind", "lost_device"], ["approve", "--tenant", TENANT, "--recovery", RECOVERY], ["deny", "--tenant", TENANT, "--recovery", RECOVERY], ["cancel", "--tenant", TENANT, "--recovery", RECOVERY],
      ["complete", "--tenant", TENANT, "--recovery", RECOVERY], ["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "sms", "--secret-key", "RECOVERY_CONTACT_P1"], ["contact-test", "--tenant", TENANT, "--contact", CONTACT],
      ["contact-confirm", "--tenant", TENANT, "--contact", CONTACT, "--code", "ABC"], ["contact-remove", "--tenant", TENANT, "--contact", CONTACT], ["succession-enable", "--tenant", TENANT], ["succession-disable", "--tenant", TENANT],
      ["succession-custodian-add", "--tenant", TENANT, "--person", "p2"], ["succession-custodian-remove", "--tenant", TENANT, "--person", "p2"],
      ["succession-start", "--tenant", TENANT, "--subject", "p1", "--trigger", "owner_unreachable", "--proof-kind", "custodian_attestation", "--proof-ref", "r1"], ["succession-complete", "--tenant", TENANT, "--recovery", RECOVERY, "--capabilities", "audit_read"],
      ["succession-revoke", "--tenant", TENANT, "--recovery", RECOVERY]
    ];
    for (const argv of writes) {
      const dry = harness();
      expect(await runRecoveryCli(argv, dry.ctx), argv[0]).toBe(0);
      expect(dry.out.join("\n"), argv[0]).toContain("DRY-RUN");
      expect(dry.calls, argv[0]).toEqual([]);
      const wrong = harness();
      expect(await runRecoveryCli([...argv, "--confirm", "annen-tenant"], wrong.ctx), argv[0]).toBe(2);
      expect(wrong.calls, argv[0]).toEqual([]);
    }
  });
});

describe("C: kommandoene kaller riktig tjeneste med riktige verdier", () => {
  it("ordinær recovery: request, approve, deny, cancel, approve-signed (fra stdin og fil), complete (billetten skrives ÉN gang)", async () => {
    let h = harness();
    expect(await runRecoveryCli(["request", "--tenant", TENANT, "--person", "p1", "--kind", "new_passkey", "--confirm", TENANT], h.ctx)).toBe(0);
    expect(callsOf(h.calls, "requestAndAdvance")[0]?.args).toEqual([{ tenant_id: TENANT, person_id: "p1", kind: "new_passkey", via: "operator_cli" }]);
    h = harness();
    await runRecoveryCli(["approve", "--tenant", TENANT, "--recovery", RECOVERY, "--confirm", TENANT], h.ctx);
    await runRecoveryCli(["deny", "--tenant", TENANT, "--recovery", RECOVERY, "--confirm", TENANT], h.ctx);
    expect(callsOf(h.calls, "operatorDecision").map((c) => (c.args[0] as { decision: string }).decision)).toEqual(["approve", "deny"]);
    await runRecoveryCli(["cancel", "--tenant", TENANT, "--recovery", RECOVERY, "--confirm", TENANT], h.ctx);
    expect(callsOf(h.calls, "cancelByOwner")[0]?.args).toEqual([{ tenant_id: TENANT, recovery_id: RECOVERY }]);
    await runRecoveryCli(["approve-signed", "--tenant", TENANT, "--recovery", RECOVERY, "--stdin", "--confirm", TENANT], h.ctx);
    await runRecoveryCli(["approve-signed", "--tenant", TENANT, "--recovery", RECOVERY, "--file", "/finnes", "--confirm", TENANT], h.ctx);
    expect(callsOf(h.calls, "recordApproval").map((c) => (c.args[0] as { approval: unknown }).approval)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(await runRecoveryCli(["approve-signed", "--tenant", TENANT, "--recovery", RECOVERY, "--file", "/mangler", "--confirm", TENANT], h.ctx)).toBe(3);
    const completed = harness();
    expect(await runRecoveryCli(["complete", "--tenant", TENANT, "--recovery", RECOVERY, "--device-kind", "mac", "--ttl-minutes", "30", "--confirm", TENANT], completed.ctx)).toBe(0);
    expect(callsOf(completed.calls, "complete")[0]?.args).toEqual([{ tenant_id: TENANT, recovery_id: RECOVERY, device_kind: "mac", ttl_minutes: 30 }]);
    expect(completed.out.filter((line) => line === "enr_hemmelig")).toHaveLength(1);
  });

  it("kontakter: peker (aldri verdi), test-send, bekreftelse med kode og fjerning", async () => {
    const h = harness();
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--secret-key", "RECOVERY_CONTACT_P1", "--confirm", TENANT], h.ctx)).toBe(0);
    expect(callsOf(h.calls, "register")[0]?.args).toEqual([{ tenant_id: TENANT, person_id: "p1", kind: "telegram", secret_path: "/recovery/contacts", secret_key: "RECOVERY_CONTACT_P1", actor_ref: "person:eier-1" }]);
    await runRecoveryCli(["contact-test", "--tenant", TENANT, "--contact", CONTACT, "--confirm", TENANT], h.ctx);
    await runRecoveryCli(["contact-confirm", "--tenant", TENANT, "--contact", CONTACT, "--code", "ABCDE12345", "--confirm", TENANT], h.ctx);
    await runRecoveryCli(["contact-remove", "--tenant", TENANT, "--contact", CONTACT, "--confirm", TENANT], h.ctx);
    expect(callsOf(h.calls, "sendTest")[0]?.args).toEqual([TENANT, CONTACT]);
    expect(callsOf(h.calls, "confirmTest")[0]?.args).toEqual([TENANT, CONTACT, "ABCDE12345"]);
    expect(callsOf(h.calls, "remove")[0]?.args).toEqual([TENANT, CONTACT]);
  });

  it("succession: aktivering, custodians, start, fullføring (lukket liste), tilbakekall og tørrkjøring (ingen --confirm nødvendig)", async () => {
    const h = harness();
    const confirm = ["--confirm", TENANT];
    await runRecoveryCli(["succession-enable", "--tenant", TENANT, ...confirm], h.ctx);
    await runRecoveryCli(["succession-disable", "--tenant", TENANT, ...confirm], h.ctx);
    await runRecoveryCli(["succession-custodian-add", "--tenant", TENANT, "--person", "p2", ...confirm], h.ctx);
    await runRecoveryCli(["succession-custodian-remove", "--tenant", TENANT, "--person", "p2", ...confirm], h.ctx);
    expect(callsOf(h.calls, "enableTenant")[0]?.args).toEqual([{ tenant_id: TENANT, by: "person:eier-1" }]);
    expect(callsOf(h.calls, "disableTenant")[0]?.args).toEqual([{ tenant_id: TENANT }]);
    expect(callsOf(h.calls, "addCustodian")[0]?.args).toEqual([{ tenant_id: TENANT, person_id: "p2", by: "person:eier-1" }]);
    expect(callsOf(h.calls, "removeCustodian")[0]?.args).toEqual([{ tenant_id: TENANT, person_id: "p2" }]);
    expect(await runRecoveryCli(["succession-start", "--tenant", TENANT, "--subject", "p1", "--trigger", "owner_unreachable", "--proof-kind", "custodian_attestation", "--proof-ref", "att-1", "--cooling-off-s", "172800", ...confirm], h.ctx)).toBe(0);
    expect(callsOf(h.calls, "start")[0]?.args).toEqual([{ tenant_id: TENANT, subject_person_id: "p1", trigger: "owner_unreachable", proof_kind: "custodian_attestation", proof_ref: "att-1", cooling_off_s: 172_800 }]);
    expect(await runRecoveryCli(["succession-complete", "--tenant", TENANT, "--recovery", RECOVERY, "--capabilities", "audit_read, backup_verify", "--days", "7", ...confirm], h.ctx)).toBe(0);
    expect(callsOf(h.calls, "scomplete")[0]?.args).toEqual([{ tenant_id: TENANT, recovery_id: RECOVERY, capabilities: ["audit_read", "backup_verify"], days: 7 }]);
    await runRecoveryCli(["succession-revoke", "--tenant", TENANT, "--recovery", RECOVERY, "--person", "p2", ...confirm], h.ctx);
    expect(callsOf(h.calls, "revoke")[0]?.args).toEqual([{ tenant_id: TENANT, recovery_id: RECOVERY, person_id: "p2" }]);
    const sim = harness();
    expect(await runRecoveryCli(["succession-simulate", "--tenant", TENANT, "--subject", "p1", "--capabilities", "audit_read", "--days", "14", "--now", "2026-12-03T06:00:00Z"], sim.ctx)).toBe(0);
    expect(callsOf(sim.calls, "simulate")[0]?.args).toEqual([{ tenant_id: TENANT, subject_person_id: "p1", capabilities: ["audit_read"], capability_days: 14, now_ms: Date.parse("2026-12-03T06:00:00Z") }]);
    expect(sim.out.join("\n")).toContain("TØRRKJØRING (ingenting opprettet eller sendt): KLAR");
  });

  it("en avvisning gir exit 3 med den faste koden (aldri en rå feiltekst), og status leser kun (ingen skriving)", async () => {
    const h = harness({ succession: { start: () => Promise.resolve({ ok: false, code: "owner_not_notifiable" }) }, admin: { operatorDecision: () => Promise.resolve({ ok: false, code: "operator_not_allowed" }) } });
    expect(await runRecoveryCli(["succession-start", "--tenant", TENANT, "--subject", "p1", "--trigger", "owner_unreachable", "--proof-kind", "custodian_attestation", "--proof-ref", "att-1", "--confirm", TENANT], h.ctx)).toBe(3);
    expect(await runRecoveryCli(["approve", "--tenant", TENANT, "--recovery", RECOVERY, "--confirm", TENANT], h.ctx)).toBe(3);
    expect(h.err).toEqual(["AVVIST: owner_not_notifiable", "AVVIST: operator_not_allowed"]);
    const status = harness();
    expect(await runRecoveryCli(["status", "--tenant", TENANT], status.ctx)).toBe(0);
    expect(await runRecoveryCli(["succession-status", "--tenant", TENANT], status.ctx)).toBe(0);
    expect(status.calls.every((c) => c.name === "query")).toBe(true);
    expect(status.calls.every((c) => /^\s*SELECT/i.test(String(c.args[0])))).toBe(true);
  });
});

describe("D: terminalen er trygg", () => {
  it("styre-, retnings- og usynlige tegn i en verdi som gjentas i en feilmelding vises som \\u{hex}", async () => {
    const h = harness();
    expect(await runRecoveryCli(["status", "--ukjent\u001b[31m", "x"], h.ctx)).toBe(2);
    expect(h.text()).not.toContain("\u001b");
    expect(h.text()).toContain("\\u{1b}");
    const rlo = harness({ succession: { start: () => Promise.resolve({ ok: false, code: "kode" }) } });
    await runRecoveryCli(["status", "--tenant", `${TENANT}‮`], rlo.ctx);
    expect(rlo.text()).not.toContain("‮");
  });
});
