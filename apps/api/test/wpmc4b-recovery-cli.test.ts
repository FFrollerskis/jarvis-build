import { describe, expect, it } from "vitest";
import { RECOVERY_CONTACT_KEY_SLOTS, recoveryContactSecretKey, recoveryContactSecretKeys } from "@jarvis/contracts";
import { RecoveryCliUsageError, parseRecoveryCliArgs, runRecoveryCli, type RecoveryCliContext } from "../src/recovery-cli.ts";

/**
 * WP-MC4b K5/K6/K7: eier-CLI-en for recovery og succession (`recovery-cli.ts`), mot stub-tjenester (tjenestene selv er DB-testet i @jarvis/core). Beviser: streng argumentparsing (ukjente flagg, duplikater, mønstre), DRY-RUN uten `--confirm <tenant>`, at bekreftelsen må være NØYAKTIG
 * tenant-id-en, at hver kommando kaller riktig tjeneste med riktige verdier, at en avvisning gir exit 3, at utskriften er trygg for terminalen (`terminalSafe`) og at hemmeligheter aldri skrives (billetten KUN ved fullføring, aldri kontaktverdier).
 */
const TENANT = "tenant-eksempel";
const RECOVERY = "rec-00000000-0000-4000-8000-000000000001";
const CONTACT = "rcn-00000000-0000-4000-8000-000000000002";
const CANCEL_CODE = `rct_${"0123456789abcdef".repeat(3)}`;

interface Calls { name: string; args: unknown[] }

/** `usedKeys`: nøkkelnavn som allerede er i bruk av en ventende eller aktiv kontakt for personen (svaret på CLI-ens spørring etter ledige plasser). */
function harness(over: Partial<{ [K in "recovery" | "admin" | "succession" | "contacts"]: Record<string, unknown> }> = {}, usedKeys: readonly string[] = []) {
  const calls: Calls[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const rec = (name: string, result: unknown) => (...args: unknown[]) => {
    calls.push({ name, args });
    return Promise.resolve(result);
  };
  const ctx = {
    adminPool: { query: (sql: string) => { calls.push({ name: "query", args: [sql] }); return Promise.resolve({ rows: /secret_key FROM recovery_contacts/.test(sql) ? usedKeys.map((secret_key) => ({ secret_key })) : [] }); } },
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
    contacts: { register: rec("register", { ok: true, contact_id: CONTACT, state: "pending_test" }), sendTest: rec("sendTest", { ok: true }), confirmTest: rec("confirmTest", { ok: true, state: "active" }), remove: rec("remove", { ok: true }), cancelChange: rec("cancelChange", { ok: true }), ...(over.contacts ?? {}) },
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
      ["approve-signed", "--tenant", TENANT, "--recovery", RECOVERY, "--stdin", "--file", "/finnes"],
      // fiks-runde 1: avbruddskoden for et kontaktbytte (mangler, feil form, kode med store bokstaver) og et kontaktnavn som ikke har den avledede formen
      ["contact-cancel-change", "--tenant", TENANT, "--contact", CONTACT], ["contact-cancel-change", "--tenant", TENANT, "--contact", CONTACT, "--code", "rct_kort"], ["contact-cancel-change", "--tenant", TENANT, "--contact", CONTACT, "--code", CANCEL_CODE.toUpperCase()],
      ["contact-cancel-change", "--tenant", TENANT, "--code", CANCEL_CODE], ["contact-add", "--tenant", TENANT, "--person", "p", "--kind", "sms", "--secret-key", "RECOVERY_CONTACT_P1"], ["contact-add", "--tenant", TENANT, "--person", "p", "--kind", "sms", "--secret-key", recoveryContactSecretKey(TENANT, "p").toLowerCase()]
    ];
    for (const argv of bad) expect(() => parseRecoveryCliArgs(argv), argv.join(" ")).toThrow(RecoveryCliUsageError);
    // fiks-runde 1 (B-L2/F-E): en recovery-billett kan kun bære en ekte brukerenhet; tjeneste-, port- og skriptklienter (og `legacy_unknown`) avvises, ekte brukerenheter går
    for (const kind of ["service", "api_client", "voice_gateway", "telegram_gateway", "legacy_unknown"]) {
      expect(() => parseRecoveryCliArgs(["complete", "--tenant", TENANT, "--recovery", RECOVERY, "--device-kind", kind]), kind).toThrow(RecoveryCliUsageError);
    }
    for (const kind of ["iphone", "watch", "mac", "windows", "web_browser"]) {
      expect(parseRecoveryCliArgs(["complete", "--tenant", TENANT, "--recovery", RECOVERY, "--device-kind", kind]).flags["device-kind"], kind).toBe(kind);
    }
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
      ["complete", "--tenant", TENANT, "--recovery", RECOVERY], ["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "sms", "--secret-key", recoveryContactSecretKey(TENANT, "p1")], ["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "sms"], ["contact-test", "--tenant", TENANT, "--contact", CONTACT],
      ["contact-confirm", "--tenant", TENANT, "--contact", CONTACT, "--code", "ABC"], ["contact-remove", "--tenant", TENANT, "--contact", CONTACT], ["contact-cancel-change", "--tenant", TENANT, "--contact", CONTACT, "--code", CANCEL_CODE], ["succession-enable", "--tenant", TENANT], ["succession-disable", "--tenant", TENANT],
      ["succession-custodian-add", "--tenant", TENANT, "--person", "p2"], ["succession-custodian-remove", "--tenant", TENANT, "--person", "p2"],
      ["succession-start", "--tenant", TENANT, "--subject", "p1", "--trigger", "owner_unreachable", "--proof-kind", "custodian_attestation", "--proof-ref", "r1"], ["succession-complete", "--tenant", TENANT, "--recovery", RECOVERY, "--capabilities", "audit_read"],
      ["succession-revoke", "--tenant", TENANT, "--recovery", RECOVERY]
    ];
    for (const argv of writes) {
      const dry = harness();
      expect(await runRecoveryCli(argv, dry.ctx), argv[0]).toBe(0);
      expect(dry.out.join("\n"), argv[0]).toContain("DRY-RUN");
      if (argv[0] === "contact-add") {
        // (kun contact-add leser (SELECT) hvilke plasser som er ledige for å skrive ut navnet; aldri en tjeneste, aldri en skriving)
        expect(dry.calls.filter((c) => c.name !== "query"), argv[0]).toEqual([]);
        expect(dry.calls.every((c) => /^\s*SELECT/i.test(String(c.args[0]))), argv[0]).toBe(true);
        expect(dry.out.join("\n")).toContain(`Kontaktnavn: ${recoveryContactSecretKey(TENANT, "p1")}`);
      } else {
        expect(dry.calls, argv[0]).toEqual([]);
      }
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
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--secret-key", recoveryContactSecretKey(TENANT, "p1"), "--confirm", TENANT], h.ctx)).toBe(0);
    expect(callsOf(h.calls, "register")[0]?.args).toEqual([{ tenant_id: TENANT, person_id: "p1", kind: "telegram", secret_path: "/recovery/contacts", secret_key: recoveryContactSecretKey(TENANT, "p1"), actor_ref: "person:eier-1" }]);
    await runRecoveryCli(["contact-test", "--tenant", TENANT, "--contact", CONTACT, "--confirm", TENANT], h.ctx);
    await runRecoveryCli(["contact-confirm", "--tenant", TENANT, "--contact", CONTACT, "--code", "ABCDE12345", "--confirm", TENANT], h.ctx);
    await runRecoveryCli(["contact-remove", "--tenant", TENANT, "--contact", CONTACT, "--confirm", TENANT], h.ctx);
    expect(callsOf(h.calls, "sendTest")[0]?.args).toEqual([TENANT, CONTACT]);
    expect(callsOf(h.calls, "confirmTest")[0]?.args).toEqual([TENANT, CONTACT, "ABCDE12345"]);
    expect(callsOf(h.calls, "remove")[0]?.args).toEqual([TENANT, CONTACT]);
  });

  it("kontaktnavnet er AVLEDET (fiks-runde 1, B-L1): uten --secret-key velges den første ledige plassen (og navnet skrives ut), et oppgitt navn må være avledet av (tenant, person), og er alle ti plassene i bruk avvises kommandoen", async () => {
    const keys = recoveryContactSecretKeys(TENANT, "p1");
    expect(keys).toHaveLength(RECOVERY_CONTACT_KEY_SLOTS);
    const registeredKey = (h: ReturnType<typeof harness>): unknown => (callsOf(h.calls, "register")[0]?.args[0] as { secret_key?: string } | undefined)?.secret_key;
    // ingen plasser i bruk: plass 0 (lead-formelen); en aktiv kontakt på plass 0: plass 1 (den gamle kontakten beholder sin verdi og kan varsles om byttet)
    const first = harness();
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--confirm", TENANT], first.ctx)).toBe(0);
    expect(registeredKey(first)).toBe(keys[0]);
    expect(first.out.join("\n")).toContain(`med navnet ${keys[0]}`);
    const second = harness({}, [keys[0] as string]);
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--confirm", TENANT], second.ctx)).toBe(0);
    expect(registeredKey(second)).toBe(keys[1]);
    const third = harness({}, [keys[0] as string, keys[1] as string, keys[3] as string]);
    await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--confirm", TENANT], third.ctx);
    expect(registeredKey(third)).toBe(keys[2]);
    // et oppgitt navn som ikke er avledet av dette subjektet (en annen persons, en annen tenants) avvises FØR noe registreres, også i dry-run
    for (const foreign of [recoveryContactSecretKey(TENANT, "p2"), recoveryContactSecretKey("annen-tenant", "p1"), recoveryContactSecretKey(TENANT, "p1", RECOVERY_CONTACT_KEY_SLOTS)]) {
      const h = harness();
      expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--secret-key", foreign, "--confirm", TENANT], h.ctx), foreign).toBe(3);
      expect(h.err).toEqual(["AVVIST: secret_key_not_derived"]);
      expect(callsOf(h.calls, "register")).toEqual([]);
      const dry = harness();
      expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--secret-key", foreign], dry.ctx)).toBe(3);
      expect(dry.out).toEqual([]);
    }
    // alle ti plasser i bruk: ingen ledig plass
    const full = harness({}, keys);
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--confirm", TENANT], full.ctx)).toBe(3);
    expect(full.err).toEqual(["AVVIST: no_free_contact_slot"]);
    expect(callsOf(full.calls, "register")).toEqual([]);
    // et bytte (pending_change) forklares i utskriften
    const change = harness({ contacts: { register: () => Promise.resolve({ ok: true, contact_id: CONTACT, state: "pending_change" }) } });
    await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--confirm", TENANT], change.ctx);
    expect(change.out.join("\n")).toContain("BYTTE");
  });

  it("(fiks-runde 3, D8) avvisningene i tørrkjøringen (uten --confirm) er pinnet ordrett: når alle ti plassene er opptatt sier teksten at også en kontakt FJERNET siste 24 timer opptar en plass, og et navn som ikke er avledet har sin egen tekst; ingen tjeneste kalles og ingenting skrives til stdout", async () => {
    const keys = recoveryContactSecretKeys(TENANT, "p1");
    const full = harness({}, keys);
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram"], full.ctx)).toBe(3);
    expect(full.err).toEqual(["AVVIST: no_free_contact_slot (alle ti plassene er i bruk av ventende eller aktive kontakter, eller av en kontakt som er fjernet siste 24 timer)"]);
    expect(full.out).toEqual([]);
    expect(callsOf(full.calls, "register")).toEqual([]);
    const foreign = harness();
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram", "--secret-key", recoveryContactSecretKey(TENANT, "p2")], foreign.ctx)).toBe(3);
    expect(foreign.err).toEqual(["AVVIST: secret_key_not_derived (navnet er ikke avledet av (tenant, person))"]);
    expect(foreign.out).toEqual([]);
    expect(callsOf(foreign.calls, "register")).toEqual([]);
    // en ledig plass (nr. 10 av ti) gir navnet og tørrkjøringslinjen, og ingen avvisningstekst
    const free = harness({}, keys.slice(0, RECOVERY_CONTACT_KEY_SLOTS - 1));
    expect(await runRecoveryCli(["contact-add", "--tenant", TENANT, "--person", "p1", "--kind", "telegram"], free.ctx)).toBe(0);
    expect(free.err).toEqual([]);
    expect(free.out.join("\n")).toContain(`Kontaktnavn: ${keys[RECOVERY_CONTACT_KEY_SLOTS - 1]}.`);
    expect(free.out.join("\n")).toContain("DRY-RUN: contact-add");
  });

  it("contact-cancel-change (A-M2 a): den gamle kontaktens avbruddskode avbryter et bytte; en avvisning er alltid `not_found` (ingen orakel)", async () => {
    const h = harness();
    expect(await runRecoveryCli(["contact-cancel-change", "--tenant", TENANT, "--contact", CONTACT, "--code", CANCEL_CODE, "--confirm", TENANT], h.ctx)).toBe(0);
    expect(callsOf(h.calls, "cancelChange")[0]?.args).toEqual([{ tenant_id: TENANT, contact_id: CONTACT, token: CANCEL_CODE }]);
    expect(h.out.join("\n")).toContain("avbrutt");
    expect(h.text()).not.toContain(CANCEL_CODE);
    const denied = harness({ contacts: { cancelChange: () => Promise.resolve({ ok: false }) } });
    expect(await runRecoveryCli(["contact-cancel-change", "--tenant", TENANT, "--contact", CONTACT, "--code", CANCEL_CODE, "--confirm", TENANT], denied.ctx)).toBe(3);
    expect(denied.err).toEqual(["AVVIST: not_found"]);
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
