import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, RECOVERY_CANCEL_TOKEN_RE, RECOVERY_CONTACT_TEST_CODE_RE, recoveryContactSecretKey } from "@jarvis/contracts";
import {
  EnvAlertChannelConfigSource, PgRecoveryContactSource, RECOVERY_CONTACT_NOTIFY_RETRY_AFTER_S, RECOVERY_CONTACT_TEST_BAD_TOTAL_MAX, RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX, RECOVERY_CONTACT_TEST_SEND_MAX, RecoveryContactService, RecoveryNotifier, newContactTestCode
} from "@jarvis/core";
import { FakeRecoverySecretReader, FakeRecoveryTransport, RecordingRecoverySignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { newSigningCast, type SigningCast } from "./support/wpmc4a-db.ts";
import { addActiveContact, auditOf, shiftContactActivation, shiftContactTimes } from "./support/wpmc4b-db.ts";
import { BOT_CREDENTIAL, CONTACT_PATH, channelEnv } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b K6 (§11.2): gjenopprettingskontakter mot EKTE Postgres (runtime-rollen, RLS). Pekeren er den eneste kontaktinformasjonen i databasen; en kontakt testes med en bekreftet engangskode før bruk; å ENDRE en kontakt er en høyrisikohandling (24 timers nedkjøling fra
 * databasens klokke, den GAMLE kontakten varsles med en engangskode for å avbryte, og et bytte som ikke kan varsles avvises). Kontaktbytte-angrepet: en angriper som bytter kontakten rett før en recovery får ikke de nye varslene før nedkjølingen er utløpt.
 *  A. første kontakt og testkoden · B. bytte (24 t, varsel til den gamle) · C. ingen kontaktverdi i noe lager
 *  D. FIKS-RUNDE 1 (A-M2=B-M2, A-L1, A-L2, A-L8, B-L1): varselet er BEVIST i databasen og sendes på nytt av tick, `remove` + `register` omgår aldri nedkjølingen, en aktivering som ikke treffer ruller alt tilbake, forsøksgrenser for testkoden, nøkkelnavnet er avledet av (tenant, person, plass).
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("mc4bct");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bct");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const OLD_CHAT = "960000111";
const NEW_CHAT = "970000222";
const ATTACKER_CHAT = "980000333";
/** Et oppdiktet SMS-nummer (bygget ved kjøring; ingen ekte kontaktinfo i repoet). */
const FAKE_SMS_NUMBER = `+47${"9".repeat(4)}${"0".repeat(4)}`;
/** Plassene (avledede nøkkelnavn): 0 = den eksisterende (aktive) kontakten, 1 = den nye, 2 = angriperens, 3 = SMS-nummeret, 4 = en verdi med feil form, 5 = ingen verdi. */
const SLOT = { old: 0, next: 1, attacker: 2, sms: 3, badShape: 4, none: 5 } as const;

interface Scene {
  cast: SigningCast;
  org: Org;
  transport: FakeRecoveryTransport;
  secrets: FakeRecoverySecretReader;
  sink: RecordingRecoverySignalSink;
  service: RecoveryContactService;
  source: PgRecoveryContactSource;
  oldContact: string | null;
  key(slot: number): string;
}

async function scene(opts: { existing?: boolean; platform?: boolean } = {}): Promise<Scene> {
  const cast = await newSigningCast(db, "mc4bct");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: null } });
  const key = (slot: number): string => recoveryContactSecretKey(org.tenant, cast.person, slot);
  const secrets = new FakeRecoverySecretReader();
  let oldContact: string | null = null;
  if (opts.existing === true) {
    oldContact = await addActiveContact(db, org.tenant, cast.person, "telegram", CONTACT_PATH, key(SLOT.old));
    secrets.set(CONTACT_PATH, key(SLOT.old), OLD_CHAT);
  }
  secrets.set(CONTACT_PATH, key(SLOT.next), NEW_CHAT);
  secrets.set(CONTACT_PATH, key(SLOT.attacker), ATTACKER_CHAT);
  secrets.set(CONTACT_PATH, key(SLOT.sms), FAKE_SMS_NUMBER);
  secrets.set(CONTACT_PATH, key(SLOT.badShape), "ikke-en-chat-id");
  const channel = new EnvAlertChannelConfigSource(opts.platform === false ? {} : channelEnv());
  const transport = new FakeRecoveryTransport();
  const sink = new RecordingRecoverySignalSink();
  const notifier = new RecoveryNotifier({ channel, transports: { telegram: transport } });
  return {
    cast, org, transport, secrets, sink, oldContact, key,
    service: new RecoveryContactService({ pool: app, notifier, secrets, channel, signals: sink }),
    source: new PgRecoveryContactSource({ pool: app, channel, secrets })
  };
}

const reg = (s: Scene, over: Partial<{ kind: "sms" | "telegram"; slot: number; key: string; path: string; actor: string }> = {}) =>
  s.service.register({ tenant_id: s.org.tenant, person_id: s.cast.person, kind: over.kind ?? "telegram", secret_path: over.path ?? CONTACT_PATH, secret_key: over.key ?? s.key(over.slot ?? SLOT.next), actor_ref: over.actor ?? `person:${s.cast.person}` });
const contactRow = async (tenant: string, id: string) => (await admin.query("SELECT * FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [tenant, id])).rows[0] as Record<string, unknown>;
const lastCode = (s: Scene, chat: string): string => /bekreftelseskode: ([0-9A-Z]{10})/.exec(s.transport.textsTo(chat).at(-1) ?? "")?.[1] ?? "";
const changeToken = (s: Scene): string => /avbryt-kode: (rct_[0-9a-f]{48})/.exec(s.transport.textsTo(OLD_CHAT).at(-1) ?? "")?.[1] ?? "";

describe("A: første kontakt (pending_test -> active med bekreftet test)", () => {
  it("register gir pending_test uten noen melding; sendTest sender en engangskode (kun hashen lagres); feil kode avvises, riktig kode aktiverer; revisjon og signal er faste koder", async () => {
    const s = await scene();
    const out = await reg(s);
    expect(out).toMatchObject({ ok: true, state: "pending_test" });
    if (!out.ok) return;
    expect(s.transport.sent).toEqual([]);
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: true });
    const code = lastCode(s, NEW_CHAT);
    expect(code).toMatch(RECOVERY_CONTACT_TEST_CODE_RE);
    expect(s.transport.textsTo(NEW_CHAT)[0]).toBe(`JARVIS TEST av gjenopprettingskontakt; bekreftelseskode: ${code}`);
    const pending = await contactRow(s.org.tenant, out.contact_id);
    expect(pending["state"]).toBe("pending_test");
    expect(String(pending["test_code_hash"])).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(pending)).not.toContain(code);
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, "ZZZZZZZZZZ")).toEqual({ ok: false, code: "code_invalid" });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, "kort")).toEqual({ ok: false, code: "code_invalid" });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, 12345)).toEqual({ ok: false, code: "code_invalid" });
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("pending_test");
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, code)).toEqual({ ok: true, state: "active" });
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ state: "active", secret_path: CONTACT_PATH, secret_key: s.key(SLOT.next) });
    expect((await contactRow(s.org.tenant, out.contact_id))["test_confirmed_at"]).not.toBeNull();
    expect((await contactRow(s.org.tenant, out.contact_id))["activated_at"]).toBeInstanceOf(Date);
    const changed = await auditOf(db, s.org.tenant, RECOVERY_AUDIT_TYPES.contact_changed);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ decision: "ALLOW", reason: "contact_registered", payload: { state: "pending_test", kind: "telegram", contact_id: out.contact_id } });
    expect(await auditOf(db, s.org.tenant, RECOVERY_AUDIT_TYPES.contact_activated)).toHaveLength(1);
    expect(s.sink.signals.map((x) => x.code)).toEqual(["contact_registered"]);
    // kontakten brukes nå av recovery-kilden, og adressen gjengis aldri
    const found = await s.source.forPerson(s.org.tenant, s.cast.person, "subject");
    expect(found.status).toBe("found");
    expect(JSON.stringify(found)).not.toContain(NEW_CHAT);
  });

  it("en kode er gyldig i 15 minutter fra utsendelsen (utløpt -> code_expired), og en kode kan ikke brukes uten at en test er sendt", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, "0123456789")).toEqual({ ok: false, code: "no_test_sent" });
    await s.service.sendTest(s.org.tenant, out.contact_id);
    const code = lastCode(s, NEW_CHAT);
    await shiftContactTimes(db, s.org.tenant, out.contact_id, { sentSecondsAgo: 15 * 60 + 5 });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, code)).toEqual({ ok: false, code: "code_expired" });
    // en ny test erstatter koden, og den gamle koden gjelder ikke lenger
    await s.service.sendTest(s.org.tenant, out.contact_id);
    const fresh = lastCode(s, NEW_CHAT);
    expect(fresh).not.toBe(code);
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, code)).toEqual({ ok: false, code: "code_invalid" });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, fresh)).toEqual({ ok: true, state: "active" });
    expect(newContactTestCode()).toMatch(RECOVERY_CONTACT_TEST_CODE_RE);
    expect(newContactTestCode()).not.toBe(newContactTestCode());
  });

  it("inputvalidering og kilde: ugyldig kanal/sti/nøkkel/aktør, en peker som ikke kan leses, en kanaltype som ikke er plattformkanalens og en plattformkanal som ikke er klar avvises UTEN rad", async () => {
    const s = await scene();
    // et nøkkelnavn som IKKE er avledet av dette subjektet (en annen persons, en annen tenants, et fritt navn) er alltid `input_invalid`, selv om verdien ville vært leselig
    const other = await scene();
    for (const bad of [
      { kind: "email" as never }, { path: "ikke-en-sti" }, { path: "/a/../b" }, { key: "lowercase" }, { key: "AB" }, { key: "NEW_CHAT" }, { key: other.key(SLOT.next) }, { key: recoveryContactSecretKey(s.org.tenant, "annen-person", 0) },
      { key: `${s.key(SLOT.next)}0` }, { key: recoveryContactSecretKey(s.org.tenant, s.cast.person, 10) }, { actor: "Free Text Name" }, { actor: "person:" }
    ]) {
      expect(await reg(s, bad), JSON.stringify(bad)).toEqual({ ok: false, code: "input_invalid" });
    }
    expect(await reg(s, { slot: SLOT.none })).toEqual({ ok: false, code: "contact_unreadable" });
    expect(await reg(s, { slot: SLOT.badShape })).toEqual({ ok: false, code: "contact_unreadable" });
    s.secrets.unavailableFor.add(`${CONTACT_PATH}|${s.key(SLOT.next)}`);
    expect(await reg(s)).toEqual({ ok: false, code: "contact_unreadable" });
    s.secrets.unavailableFor.clear();
    expect(await reg(s, { kind: "sms", slot: SLOT.sms })).toEqual({ ok: false, code: "channel_kind_mismatch" });
    const noChannel = await scene({ platform: false });
    expect(await reg(noChannel)).toEqual({ ok: false, code: "channel_unavailable" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_contacts WHERE tenant_id = $1", [s.org.tenant])).rows[0].n).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_contacts WHERE tenant_id = $1", [noChannel.org.tenant])).rows[0].n).toBe(0);
  });

  it("høyst én ventende kontakt per person (unik indeks): en andre registrering gir pending_exists; en ukjent eller ikke-ventende kontakt kan ikke testes", async () => {
    const s = await scene();
    const first = await reg(s);
    expect(first.ok).toBe(true);
    expect(await reg(s, { slot: SLOT.attacker })).toEqual({ ok: false, code: "pending_exists" });
    expect(await s.service.sendTest(s.org.tenant, "rcn-00000000-0000-0000-0000-000000000000")).toEqual({ ok: false, code: "not_found" });
    expect(await s.service.sendTest("T-ugyldig", "rcn-x")).toEqual({ ok: false, code: "not_found" });
    expect(await s.service.confirmTest("T-ugyldig", "rcn-x", "0123456789")).toEqual({ ok: false, code: "not_found" });
    expect(await s.service.confirmTest(s.org.tenant, "rcn-00000000-0000-0000-0000-000000000000", "0123456789")).toEqual({ ok: false, code: "not_found" });
    if (first.ok) expect(await s.service.remove(s.org.tenant, first.contact_id)).toEqual({ ok: true });
    // en kontakt som aldri var aktiv er ikke «fjernet siste 24 timer»-saken: en ny registrering er en vanlig første kontakt
    expect(await reg(s, { slot: SLOT.attacker })).toMatchObject({ ok: true, state: "pending_test" });
  });

  it("en test som ikke kan leveres er send_failed (aldri stille), og kontakten forblir ventende", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    s.transport.failures.set(NEW_CHAT, "transport_rejected");
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: false, code: "send_failed" });
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("pending_test");
    s.secrets.unavailableFor.add(`${CONTACT_PATH}|${s.key(SLOT.next)}`);
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: false, code: "contact_unreadable" });
  });
});

describe("B: å endre en kontakt er en høyrisikohandling (24 t nedkjøling, varsel til den GAMLE)", () => {
  it("bytte: den nye blir pending_change (aktiveres tidligst 24 t frem på DATABASENS klokke), den GAMLE får en melding med engangskode (kun hash lagres) og BEVISET står i databasen, og den gamle er FORTSATT den aktive kontakten", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s);
    expect(out).toMatchObject({ ok: true, state: "pending_change" });
    if (!out.ok) return;
    const row = await contactRow(s.org.tenant, out.contact_id);
    expect(row).toMatchObject({ state: "pending_change", supersedes_contact_id: s.oldContact });
    expect(row["old_contact_notified_at"]).toBeInstanceOf(Date);
    const left = (await admin.query("SELECT EXTRACT(EPOCH FROM (activate_after - clock_timestamp()))::float8 AS s FROM recovery_contacts WHERE contact_id = $1", [out.contact_id])).rows[0].s as number;
    expect(left).toBeGreaterThan(86_400 - 10);
    expect(left).toBeLessThanOrEqual(86_400);
    const texts = s.transport.textsTo(OLD_CHAT);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("KONTAKT ENDRES");
    expect(texts[0]).toContain(`org: ${s.org.tenant}`);
    expect(texts[0]).toContain(`ref: ${out.contact_id}`);
    const token = /avbryt-kode: (rct_[0-9a-f]{48})/.exec(texts[0] ?? "")?.[1] ?? "";
    expect(token).toMatch(RECOVERY_CANCEL_TOKEN_RE);
    expect(String(row["change_token_hash"])).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(s.transport.textsTo(NEW_CHAT)).toEqual([]);
    expect((await contactRow(s.org.tenant, s.oldContact as string))["state"]).toBe("active");
    // en recovery akkurat nå ville varslet den GAMLE kontakten, ikke den nye
    const found = await s.source.forPerson(s.org.tenant, s.cast.person, "subject");
    expect(found.status === "found" ? found.recipient.contact_id : null).toBe(s.oldContact);
    expect((await auditOf(db, s.org.tenant, RECOVERY_AUDIT_TYPES.contact_changed)).at(-1)).toMatchObject({ reason: "contact_change_requested", payload: { state: "pending_change", contact_id: out.contact_id } });
    expect(s.sink.signals.at(-1)).toMatchObject({ kind: "contact_changed", code: "contact_change_requested" });
  });

  it("testen bekreftes, men byttet aktiveres FØRST når nedkjølingen er utløpt: tick før 24 t gjør ingenting; etter 24 t blir den nye aktiv og den gamle superseded (samme transaksjon)", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    await s.service.sendTest(s.org.tenant, out.contact_id);
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, lastCode(s, NEW_CHAT))).toEqual({ ok: true, state: "pending_change" });
    expect(await s.service.tick()).toMatchObject({ activated: 0, notified: 0 });
    await shiftContactActivation(db, s.org.tenant, out.contact_id, 60);
    expect(await s.service.tick()).toMatchObject({ activated: 0 });
    await shiftContactActivation(db, s.org.tenant, out.contact_id, -1);
    expect((await s.service.tick()).activated).toBe(1);
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("active");
    expect((await contactRow(s.org.tenant, s.oldContact as string))["state"]).toBe("superseded");
    const found = await s.source.forPerson(s.org.tenant, s.cast.person, "subject");
    expect(found.status === "found" ? found.recipient.contact_id : null).toBe(out.contact_id);
    expect(await auditOf(db, s.org.tenant, RECOVERY_AUDIT_TYPES.contact_activated)).toHaveLength(1);
    expect((await s.service.tick()).activated).toBe(0);
  });

  it("uten bekreftet test aktiveres byttet ALDRI, uansett tid (databasen avviser også en aktivering uten test og før nedkjølingen)", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    await shiftContactActivation(db, s.org.tenant, out.contact_id, -3600);
    expect((await s.service.tick()).activated).toBe(0);
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("pending_change");
    await expect(admin.query("UPDATE recovery_contacts SET state = 'active' WHERE contact_id = $1", [out.contact_id])).rejects.toMatchObject({ code: "23514" });
    const early = await scene({ existing: true });
    const out2 = await reg(early);
    if (!out2.ok) throw new Error("forventet ok");
    await early.service.sendTest(early.org.tenant, out2.contact_id);
    await early.service.confirmTest(early.org.tenant, out2.contact_id, lastCode(early, NEW_CHAT));
    await expect(admin.query("UPDATE recovery_contacts SET state = 'active' WHERE contact_id = $1", [out2.contact_id])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contact_change_not_ready") });
  });

  it("den GAMLE kontaktens engangskode avbryter byttet (den nye fjernes, revisjon og signal); replay, feil kode og aktivert bytte gir samme svar (ok: false)", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s, { slot: SLOT.attacker });
    if (!out.ok) throw new Error("forventet ok");
    const token = changeToken(s);
    expect(await s.service.cancelChange({ tenant_id: s.org.tenant, contact_id: out.contact_id, token: `rct_${"0".repeat(48)}` })).toEqual({ ok: false });
    expect(await s.service.cancelChange({ tenant_id: s.org.tenant, contact_id: out.contact_id, token: "ikke-et-token" })).toEqual({ ok: false });
    expect(await s.service.cancelChange({ tenant_id: s.org.tenant, contact_id: "rcn-00000000-0000-0000-0000-000000000000", token })).toEqual({ ok: false });
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("pending_change");
    expect(await s.service.cancelChange({ tenant_id: s.org.tenant, contact_id: out.contact_id, token })).toEqual({ ok: true });
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("removed");
    expect((await contactRow(s.org.tenant, s.oldContact as string))["state"]).toBe("active");
    expect(await s.service.cancelChange({ tenant_id: s.org.tenant, contact_id: out.contact_id, token })).toEqual({ ok: false });
    expect((await auditOf(db, s.org.tenant, RECOVERY_AUDIT_TYPES.contact_change_cancelled))).toHaveLength(1);
    expect(s.sink.kinds()).toContain("contact_change_cancelled");
    // et token til den ene kontakten avbryter aldri en annen persons bytte
    const other = await scene({ existing: true });
    const otherOut = await reg(other);
    if (!otherOut.ok) throw new Error("forventet ok");
    expect(await other.service.cancelChange({ tenant_id: other.org.tenant, contact_id: otherOut.contact_id, token })).toEqual({ ok: false });
  });

  it("kontaktbytte-angrepet: en angriper som bytter kontakten rett før en recovery får INGEN varsler (den gamle er aktiv i 24 t), og eieren får koden for å avbryte", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s, { slot: SLOT.attacker, actor: "system:angriper" });
    if (!out.ok) throw new Error("forventet ok");
    // kilden som en recovery bruker akkurat nå
    const found = await s.source.forPerson(s.org.tenant, s.cast.person, "subject");
    expect(found.status === "found" ? found.recipient.contact_id : null).toBe(s.oldContact);
    expect(s.transport.textsTo(ATTACKER_CHAT)).toEqual([]);
    expect(s.transport.textsTo(OLD_CHAT)[0]).toContain("avbryt-kode");
  });

  it("kan den GAMLE kontakten ikke varsles (feil, utilgjengelig eller uleselig) avvises byttet og den nye fjernes: aldri et bytte uten at den gamle er varslet", async () => {
    const failing = await scene({ existing: true });
    failing.transport.failures.set(OLD_CHAT, "transport_rejected");
    expect(await reg(failing)).toEqual({ ok: false, code: "old_contact_not_notified" });
    const rows = (await admin.query("SELECT state, old_contact_notified_at FROM recovery_contacts WHERE tenant_id = $1 ORDER BY created_at", [failing.org.tenant])).rows as Array<{ state: string; old_contact_notified_at: Date | null }>;
    expect(rows.map((r) => r.state)).toEqual(["active", "removed"]);
    expect(rows[1]?.old_contact_notified_at).toBeNull();
    const unreadable = await scene({ existing: true });
    unreadable.secrets.values.delete(`${CONTACT_PATH}|${unreadable.key(SLOT.old)}`);
    expect(await reg(unreadable)).toEqual({ ok: false, code: "old_contact_not_notified" });
    // etter et avvist bytte kan et nytt forsøk gjøres (den fjernede teller ikke som ventende)
    failing.transport.failures.clear();
    expect(await reg(failing)).toMatchObject({ ok: true, state: "pending_change" });
  });

  it("remove: en aktiv kontakt kan fjernes (revisjon, signal), og da finnes ingen kontakt å varsle; en terminal eller ukjent kontakt gir ok:false", async () => {
    const s = await scene({ existing: true });
    expect(await s.service.remove(s.org.tenant, s.oldContact as string)).toEqual({ ok: true });
    expect((await s.source.forPerson(s.org.tenant, s.cast.person, "subject")).status).toBe("none");
    expect(await s.service.remove(s.org.tenant, s.oldContact as string)).toEqual({ ok: false });
    expect(await s.service.remove("T-ugyldig", "x")).toEqual({ ok: false });
    expect((await auditOf(db, s.org.tenant, RECOVERY_AUDIT_TYPES.contact_changed)).at(-1)).toMatchObject({ reason: "contact_removed" });
    expect((await contactRow(s.org.tenant, s.oldContact as string))["removed_at"]).toBeInstanceOf(Date);
  });
});

describe("C: ingen kontaktverdi i noe lager", () => {
  it("databasen har kun pekere (sti og nøkkelnavn), og revisjon, signaler og rader har aldri en adresse, et nummer eller en kode", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    await s.service.sendTest(s.org.tenant, out.contact_id);
    const code = lastCode(s, NEW_CHAT);
    const stores = [
      JSON.stringify((await admin.query("SELECT * FROM recovery_contacts WHERE tenant_id = $1", [s.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM audit_events WHERE tenant_id = $1", [s.org.tenant])).rows),
      JSON.stringify(s.sink.signals)
    ].join("\n");
    for (const secret of [OLD_CHAT, NEW_CHAT, ATTACKER_CHAT, BOT_CREDENTIAL, code, FAKE_SMS_NUMBER]) expect(stores, secret).not.toContain(secret);
    expect(stores).not.toContain(changeToken(s));
  });

  it("kontakter er tenant-skopet (RLS): en annen tenant ser ikke kontaktene, og en kontakt kan ikke aktiveres eller fjernes fra en annen tenant", async () => {
    const a = await scene({ existing: true });
    const b = await scene({ existing: true });
    expect(await b.service.remove(b.org.tenant, a.oldContact as string)).toEqual({ ok: false });
    expect(await a.service.sendTest(b.org.tenant, a.oldContact as string)).toEqual({ ok: false, code: "not_found" });
    expect((await contactRow(a.org.tenant, a.oldContact as string))["state"]).toBe("active");
  });
});

describe("D1: varselet til den gamle kontakten er BEVIST i databasen (A-M2 b), og tick sender det på nytt til det er levert", () => {
  /** Et bytte der prosessen døde mellom opprettelsen og varselet: raden finnes (pending_change) uten bevis og uten at noe er sendt. Satt inn som admin (en tjeneste kan ikke dø på kommando). */
  async function orphanedChange(s: Scene, slot: number = SLOT.next): Promise<string> {
    const id = `rcn-${crypto.randomUUID()}`;
    await admin.query(
      `INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, supersedes_contact_id, change_token_hash, activate_after, created_by)
       VALUES ($1, $2, $3, 'telegram', $4, $5, 'pending_change', $6, $7, now() + interval '24 hours', 'system:test')`,
      [s.org.tenant, id, s.cast.person, CONTACT_PATH, s.key(slot), s.oldContact, "a".repeat(64)]
    );
    return id;
  }

  it("R8-K4: et bytte uten varsel (prosessdød) aktiveres ALDRI: databasen avviser pending_change -> active uten bevis, og tick aktiverer ikke", async () => {
    const s = await scene({ existing: true });
    const id = await orphanedChange(s);
    expect((await contactRow(s.org.tenant, id))["old_contact_notified_at"]).toBeNull();
    // test bekreftet og nedkjølingen ute, men INGEN bevis: ingen aktivering
    await admin.query("UPDATE recovery_contacts SET test_confirmed_at = now() WHERE contact_id = $1", [id]);
    await shiftContactActivation(db, s.org.tenant, id, -3600);
    await expect(admin.query("UPDATE recovery_contacts SET state = 'active' WHERE contact_id = $1", [id])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contact_change_not_ready") });
    // tick sender IKKE med en gang (registreringens egen utsendelse skal ha tid), og aktiverer ikke uten bevis
    expect(await s.service.tick()).toMatchObject({ activated: 0, notified: 0 });
    expect((await contactRow(s.org.tenant, id))["state"]).toBe("pending_change");
    expect(s.transport.textsTo(OLD_CHAT)).toEqual([]);
  });

  it("tick sender varselet PÅ NYTT (tidligst 2 min etter opprettelsen) med en NY kode (den første ble aldri levert), setter beviset, og da kan byttet aktiveres; den gamle koden virker ikke, den nye avbryter", async () => {
    const s = await scene({ existing: true });
    const id = await orphanedChange(s);
    await admin.query("UPDATE recovery_contacts SET test_confirmed_at = now() WHERE contact_id = $1", [id]);
    await shiftContactTimes(db, s.org.tenant, id, { createdSecondsAgo: RECOVERY_CONTACT_NOTIFY_RETRY_AFTER_S + 5 });
    const summary = await s.service.tick();
    expect(summary.notified).toBe(1);
    expect(s.transport.textsTo(OLD_CHAT)).toHaveLength(1);
    const token = changeToken(s);
    expect(token).toMatch(RECOVERY_CANCEL_TOKEN_RE);
    const row = await contactRow(s.org.tenant, id);
    expect(row["old_contact_notified_at"]).toBeInstanceOf(Date);
    expect(row["change_token_hash"]).not.toBe("a".repeat(64));
    // etter beviset er koden uforanderlig (databasen), og en ny tick sender ikke mer
    await expect(admin.query("UPDATE recovery_contacts SET change_token_hash = $2 WHERE contact_id = $1", [id, "b".repeat(64)])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contact_identity_immutable") });
    expect(await s.service.tick()).toMatchObject({ notified: 0 });
    // aktivering: nedkjølingen ute + test + bevis
    await shiftContactActivation(db, s.org.tenant, id, -3600);
    expect((await s.service.tick()).activated).toBe(1);
    // (en annen verden for avbruddet: koden fra en re-sendt melding avbryter et bytte som ikke er aktivert)
    const other = await scene({ existing: true });
    const otherId = await orphanedChange(other);
    await shiftContactTimes(db, other.org.tenant, otherId, { createdSecondsAgo: 300 });
    expect((await other.service.tick()).notified).toBe(1);
    expect(await other.service.cancelChange({ tenant_id: other.org.tenant, contact_id: otherId, token: `rct_${"a".repeat(48)}` })).toEqual({ ok: false });
    expect(await other.service.cancelChange({ tenant_id: other.org.tenant, contact_id: otherId, token: changeToken(other) })).toEqual({ ok: true });
  });

  it("kan den gamle kontakten fortsatt ikke nås, forblir byttet uten bevis (aldri aktivert), og tick prøver igjen neste gang; en uleselig gammel kontakt gir det samme", async () => {
    const s = await scene({ existing: true });
    const id = await orphanedChange(s);
    await shiftContactTimes(db, s.org.tenant, id, { createdSecondsAgo: 600 });
    s.transport.failures.set(OLD_CHAT, "transport_rejected");
    expect((await s.service.tick()).notified).toBe(0);
    expect((await contactRow(s.org.tenant, id))["old_contact_notified_at"]).toBeNull();
    s.transport.failures.clear();
    s.secrets.unavailableFor.add(`${CONTACT_PATH}|${s.key(SLOT.old)}`);
    expect((await s.service.tick()).notified).toBe(0);
    s.secrets.unavailableFor.clear();
    expect((await s.service.tick()).notified).toBe(1);
    expect((await contactRow(s.org.tenant, id))["old_contact_notified_at"]).toBeInstanceOf(Date);
  });

  it("registreringens eget bevis settes KUN hvis koden den leverte fortsatt er den gjeldende (en tick som har byttet koden setter beviset selv): ingen død kode hos den gamle kontakten", async () => {
    const s = await scene({ existing: true });
    // transporten bytter koden i databasen midt i utsendelsen (som en samtidig tick ville gjort)
    const swapping = new FakeRecoveryTransport();
    const original = swapping.send.bind(swapping);
    swapping.send = async (...args: Parameters<typeof original>) => {
      await admin.query("UPDATE recovery_contacts SET change_token_hash = $2 WHERE tenant_id = $1 AND state = 'pending_change' AND old_contact_notified_at IS NULL", [s.org.tenant, "c".repeat(64)]);
      return original(...args);
    };
    const channel = new EnvAlertChannelConfigSource(channelEnv());
    const racing = new RecoveryContactService({ pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: swapping } }), secrets: s.secrets, channel });
    const out = await racing.register({ tenant_id: s.org.tenant, person_id: s.cast.person, kind: "telegram", secret_path: CONTACT_PATH, secret_key: s.key(SLOT.next), actor_ref: `person:${s.cast.person}` });
    expect(out).toMatchObject({ ok: true, state: "pending_change" });
    if (!out.ok) return;
    expect((await contactRow(s.org.tenant, out.contact_id))["old_contact_notified_at"]).toBeNull();
  });
});

describe("D2: `remove` + `register` omgår aldri nedkjølingen og varselet (A-L1)", () => {
  it("R8-K3: en aktiv kontakt som er fjernet siste 24 timer gjør en ny registrering til et BYTTE (pending_change, 24 t, den fjernede kontakten varsles), aldri en kontakt som er aktiv med en gang", async () => {
    const s = await scene({ existing: true });
    expect(await s.service.remove(s.org.tenant, s.oldContact as string)).toEqual({ ok: true });
    const out = await reg(s, { slot: SLOT.attacker, actor: "system:angriper" });
    expect(out).toMatchObject({ ok: true, state: "pending_change" });
    if (!out.ok) return;
    const row = await contactRow(s.org.tenant, out.contact_id);
    expect(row).toMatchObject({ state: "pending_change", supersedes_contact_id: s.oldContact });
    expect(row["old_contact_notified_at"]).toBeInstanceOf(Date);
    expect(s.transport.textsTo(OLD_CHAT)).toHaveLength(1);
    expect(s.transport.textsTo(OLD_CHAT)[0]).toContain("avbryt-kode");
    expect(s.transport.textsTo(ATTACKER_CHAT)).toEqual([]);
    // testen kan bekreftes, men aktiveringen venter 24 t; da er den fjernede avløst uten feil (0 rader å avløse er lovlig)
    await s.service.sendTest(s.org.tenant, out.contact_id);
    await s.service.confirmTest(s.org.tenant, out.contact_id, lastCode(s, ATTACKER_CHAT));
    expect((await s.service.tick()).activated).toBe(0);
    await shiftContactActivation(db, s.org.tenant, out.contact_id, -1);
    expect((await s.service.tick()).activated).toBe(1);
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("active");
    expect((await contactRow(s.org.tenant, s.oldContact as string))["state"]).toBe("removed");
  });

  it("(fiks-runde 1, CS01) en kontakt fjernet for 2 timer siden eller 23 t 59 min siden er fortsatt innenfor 24 timer: den nye registreringen er et BYTTE (tjenestens oppslag og databasevakten bruker samme grense), aldri en avvisning fra databasen", async () => {
    for (const secondsAgo of [2 * 3_600, 86_340]) {
      const s = await scene({ existing: true });
      expect(await s.service.remove(s.org.tenant, s.oldContact as string)).toEqual({ ok: true });
      await shiftContactTimes(db, s.org.tenant, s.oldContact as string, { removedSecondsAgo: secondsAgo });
      const out = await reg(s, { slot: SLOT.attacker });
      expect(out, `fjernet for ${secondsAgo} s siden`).toMatchObject({ ok: true, state: "pending_change" });
      if (!out.ok) continue;
      expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ state: "pending_change", supersedes_contact_id: s.oldContact });
      expect(s.transport.textsTo(OLD_CHAT)).toHaveLength(1);
    }
  });

  it("databasen avviser en `pending_test` mens en aktiv kontakt er fjernet siste 24 timer (også uten tjenesten), og når fjerningen er over 24 timer gammel er en vanlig første kontakt lov igjen", async () => {
    const s = await scene({ existing: true });
    await s.service.remove(s.org.tenant, s.oldContact as string);
    await expect(admin.query(
      "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test')",
      [s.org.tenant, `rcn-${crypto.randomUUID()}`, s.cast.person, CONTACT_PATH, s.key(SLOT.attacker)]
    )).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contact_recent_removal") });
    await shiftContactTimes(db, s.org.tenant, s.oldContact as string, { removedSecondsAgo: 86_401 });
    expect(await reg(s, { slot: SLOT.attacker })).toMatchObject({ ok: true, state: "pending_test" });
  });

  it("et bytte kan bare avløse en AKTIV kontakt (eller en aktiv som er fjernet) for SAMME person: en annen persons kontakt, en som aldri var aktiv og en ukjent gir recovery_contact_supersedes_invalid", async () => {
    const s = await scene({ existing: true });
    const other = await scene({ existing: true });
    const neverActive = await reg(s, { slot: SLOT.attacker });
    if (!neverActive.ok) throw new Error("forventet ok");
    const insert = (supersedes: string, person: string, tenant: string, key: string) => admin.query(
      `INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, supersedes_contact_id, change_token_hash, activate_after, created_by)
       VALUES ($1, $2, $3, 'telegram', $4, $5, 'pending_change', $6, $7, now(), 'system:test')`,
      [tenant, `rcn-${crypto.randomUUID()}`, person, CONTACT_PATH, key, supersedes, "d".repeat(64)]
    );
    // (BEFORE-vakten avviser FØR den unike indeksen over ventende kontakter får sett raden; derfor er årsaken alltid den samme)
    await expect(insert(other.oldContact as string, s.cast.person, s.org.tenant, s.key(SLOT.sms))).rejects.toMatchObject({ message: expect.stringContaining("recovery_contact_supersedes_invalid") });
    await expect(insert("rcn-00000000-0000-0000-0000-000000000000", s.cast.person, s.org.tenant, s.key(SLOT.sms))).rejects.toMatchObject({ message: expect.stringContaining("recovery_contact_supersedes_invalid") });
    await expect(insert(neverActive.contact_id, s.cast.person, s.org.tenant, s.key(SLOT.sms))).rejects.toMatchObject({ message: expect.stringContaining("recovery_contact_supersedes_invalid") });
    // etter et avbrutt bytte (den ventende er fjernet) kan et nytt bytte startes, og det avløser fortsatt den AKTIVE kontakten
    expect(await s.service.cancelChange({ tenant_id: s.org.tenant, contact_id: neverActive.contact_id, token: changeToken(s) })).toEqual({ ok: true });
    const second = await reg(s, { slot: SLOT.next });
    expect(second).toMatchObject({ ok: true, state: "pending_change" });
    if (second.ok) expect(await contactRow(s.org.tenant, second.contact_id)).toMatchObject({ supersedes_contact_id: s.oldContact });
  });
});

describe("D3: en aktivering som ikke treffer nøyaktig én rad ruller HELE transaksjonen tilbake (A-L2)", () => {
  it("R8-K5: skippes «ny -> active» (0 rader) står den gamle fortsatt `active` og den nye `pending_change` (aldri en tenant uten aktiv kontakt); uten skippet aktiveres byttet", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    await s.service.sendTest(s.org.tenant, out.contact_id);
    await s.service.confirmTest(s.org.tenant, out.contact_id, lastCode(s, NEW_CHAT));
    await shiftContactActivation(db, s.org.tenant, out.contact_id, -1);
    // en vakt (BEFORE UPDATE) som hopper over akkurat «pending_change -> active» (som om en samtidig avbruddskode hadde tatt raden): 0 rader treffes
    await admin.query(`CREATE FUNCTION zz_skip_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.state = 'pending_change' AND NEW.state = 'active' THEN RETURN NULL; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER aaa_zz_skip BEFORE UPDATE ON recovery_contacts FOR EACH ROW EXECUTE FUNCTION zz_skip_activation()");
    try {
      expect((await s.service.tick()).activated).toBe(0);
      expect((await contactRow(s.org.tenant, s.oldContact as string))["state"]).toBe("active");
      expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("pending_change");
      expect((await s.source.forPerson(s.org.tenant, s.cast.person, "subject")).status).toBe("found");
    } finally {
      await admin.query("DROP TRIGGER aaa_zz_skip ON recovery_contacts");
      await admin.query("DROP FUNCTION zz_skip_activation()");
    }
    expect((await s.service.tick()).activated).toBe(1);
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("active");
    expect((await contactRow(s.org.tenant, s.oldContact as string))["state"]).toBe("superseded");
  });
});

describe("D4: forsøksgrenser for testkoden (A-L8): DB-bakte tak, vindu på databasens klokke, terminal etter 10 gale", () => {
  it("sendTest: høyst 3 utsendelser per time per kontakt (den 4. er rate_limited og sender ingenting); en ny time (databasens klokke) nullstiller vinduet; databasen avviser selv en 4. telling", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    for (let i = 0; i < RECOVERY_CONTACT_TEST_SEND_MAX; i += 1) expect(await s.service.sendTest(s.org.tenant, out.contact_id), `utsendelse ${i}`).toEqual({ ok: true });
    expect(s.transport.textsTo(NEW_CHAT)).toHaveLength(RECOVERY_CONTACT_TEST_SEND_MAX);
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: false, code: "rate_limited" });
    expect(s.transport.textsTo(NEW_CHAT)).toHaveLength(RECOVERY_CONTACT_TEST_SEND_MAX);
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ test_sends_in_window: RECOVERY_CONTACT_TEST_SEND_MAX });
    // databasen alene: en 4. telling i samme vindu er et CHECK-/vaktbrudd (også som admin)
    await expect(admin.query("UPDATE recovery_contacts SET test_sends_in_window = 4 WHERE contact_id = $1", [out.contact_id])).rejects.toMatchObject({ code: "23514" });
    await shiftContactTimes(db, s.org.tenant, out.contact_id, { sendWindowSecondsAgo: 3_601 });
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: true });
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ test_sends_in_window: 1 });
  });

  it("et vindu som startet med BARE ÉN utsendelse starter på nytt når timen er gått (telleren står uendret på 1, men vinduets start flyttes), og taket slår inn i det nye vinduet: ingen ubegrenset flom etter første time", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: true });
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ test_sends_in_window: 1 });
    await shiftContactTimes(db, s.org.tenant, out.contact_id, { sendWindowSecondsAgo: 3_601 });
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: true });
    const age = (await admin.query("SELECT EXTRACT(EPOCH FROM (clock_timestamp() - test_send_window_start))::float8 AS s FROM recovery_contacts WHERE contact_id = $1", [out.contact_id])).rows[0].s as number;
    expect(age).toBeLessThan(60);
    for (let i = 0; i < RECOVERY_CONTACT_TEST_SEND_MAX - 1; i += 1) expect(await s.service.sendTest(s.org.tenant, out.contact_id), `utsendelse ${i} i det nye vinduet`).toEqual({ ok: true });
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: false, code: "rate_limited" });
    expect(s.transport.textsTo(NEW_CHAT)).toHaveLength(2 + RECOVERY_CONTACT_TEST_SEND_MAX - 1);
    // databasen alene: en utsendelse (`test_sent_at` endres) uten at telleren øker avvises mens vinduet løper
    await expect(admin.query("UPDATE recovery_contacts SET test_sent_at = clock_timestamp() WHERE contact_id = $1", [out.contact_id])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contact_attempts_invalid") });
  });

  it("confirmTest: høyst 5 gale koder per time (den 6. forsøket er rate_limited, selv med RIKTIG kode, og teller ikke); en ny time åpner for riktig kode igjen", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    await s.service.sendTest(s.org.tenant, out.contact_id);
    const code = lastCode(s, NEW_CHAT);
    for (let i = 0; i < RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX; i += 1) expect(await s.service.confirmTest(s.org.tenant, out.contact_id, "ZZZZZZZZZZ"), `gal kode ${i}`).toEqual({ ok: false, code: "code_invalid" });
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ test_bad_codes: RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX, test_bad_in_window: RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, code)).toEqual({ ok: false, code: "rate_limited" });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, "ZZZZZZZZZZ")).toEqual({ ok: false, code: "rate_limited" });
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ test_bad_codes: RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX, state: "pending_test" });
    await expect(admin.query("UPDATE recovery_contacts SET test_bad_codes = test_bad_codes + 1, test_bad_in_window = 6 WHERE contact_id = $1", [out.contact_id])).rejects.toMatchObject({ code: "23514" });
    await shiftContactTimes(db, s.org.tenant, out.contact_id, { badWindowSecondsAgo: 3_601 });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, code)).toEqual({ ok: true, state: "active" });
  });

  it("den 10. gale koden gjør kontakten TERMINAL (removed; attempts_exhausted; revisjon og signal), også over flere timer; en terminal kontakt kan ikke testes eller bekreftes", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    await s.service.sendTest(s.org.tenant, out.contact_id);
    const code = lastCode(s, NEW_CHAT);
    let last: unknown;
    for (let i = 0; i < RECOVERY_CONTACT_TEST_BAD_TOTAL_MAX; i += 1) {
      if (i > 0 && i % RECOVERY_CONTACT_TEST_BAD_WINDOW_MAX === 0) await shiftContactTimes(db, s.org.tenant, out.contact_id, { badWindowSecondsAgo: 3_601 });
      last = await s.service.confirmTest(s.org.tenant, out.contact_id, "ZZZZZZZZZZ");
    }
    expect(last).toEqual({ ok: false, code: "attempts_exhausted" });
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ state: "removed", test_bad_codes: RECOVERY_CONTACT_TEST_BAD_TOTAL_MAX });
    expect((await auditOf(db, s.org.tenant, RECOVERY_AUDIT_TYPES.contact_changed)).at(-1)).toMatchObject({ decision: "DENY", reason: "contact_attempts_exhausted" });
    expect(s.sink.signals.at(-1)).toMatchObject({ kind: "contact_changed", code: "contact_attempts_exhausted" });
    expect(await s.service.confirmTest(s.org.tenant, out.contact_id, code)).toEqual({ ok: false, code: "not_pending" });
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: false, code: "not_pending" });
    // databasen: 10 gale koder kan ikke stå på en ikke-terminal rad (CHECK; også når vakten er av)
    const fresh = await scene();
    const f = await reg(fresh);
    if (!f.ok) throw new Error("forventet ok");
    await admin.query("ALTER TABLE recovery_contacts DISABLE TRIGGER recovery_contacts_guard");
    try {
      await expect(admin.query("UPDATE recovery_contacts SET test_bad_codes = 10 WHERE contact_id = $1", [f.contact_id])).rejects.toMatchObject({ code: "23514" });
    } finally {
      await admin.query("ALTER TABLE recovery_contacts ENABLE TRIGGER recovery_contacts_guard");
    }
  });

  it("tellerne er forsvarlige mot en klient som juger: en gal kode må alltid telle +1 (både vindu og total), og et vindu kan kun nullstilles når timen er gått", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    const bad = (set: string) => admin.query(`UPDATE recovery_contacts SET ${set} WHERE contact_id = $1`, [out.contact_id]);
    await expect(bad("test_bad_codes = 2, test_bad_in_window = 2")).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contact_attempts_invalid") });
    await expect(bad("test_bad_codes = 1, test_bad_in_window = 5")).rejects.toMatchObject({ message: expect.stringContaining("recovery_contact_attempts_invalid") });
    await bad("test_bad_codes = 1, test_bad_in_window = 1");
    // vinduet løper (under en time): en nullstilling til 1 er ikke lov, +1 er det
    await expect(bad("test_bad_codes = 2, test_bad_in_window = 1")).rejects.toMatchObject({ message: expect.stringContaining("recovery_contact_attempts_invalid") });
    await bad("test_bad_codes = 2, test_bad_in_window = 2");
    await expect(bad("test_bad_codes = 1, test_bad_in_window = 1")).rejects.toMatchObject({ message: expect.stringContaining("recovery_contact_attempts_invalid") });
    await expect(admin.query("UPDATE recovery_contacts SET test_sends_in_window = 2 WHERE contact_id = $1", [out.contact_id])).rejects.toMatchObject({ message: expect.stringContaining("recovery_contact_attempts_invalid") });
  });
});

describe("D5: nøkkelnavnet er avledet av (tenant, person, plass) og håndheves av leseren, tjenesten og databasen (B-L1, A-L7)", () => {
  it("to personer og to tenanter deler aldri nøkkel (alle ti plasser er forskjellige), og en peker som ikke er avledet av dette subjektet avvises av databasen (CHECK) og aldri lest av kilden", async () => {
    const a = await scene({ existing: true });
    const b = await scene({ existing: true });
    const all = new Set<string>();
    for (const s of [a, b]) for (let slot = 0; slot < 10; slot += 1) all.add(s.key(slot));
    expect(all.size).toBe(20);
    // DB-CHECK: en annen persons navn, et fritt navn og plass 10 avvises
    const raw = (tenant: string, person: string, key: string) => admin.query(
      "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test')", [tenant, `rcn-${crypto.randomUUID()}`, person, CONTACT_PATH, key]
    );
    for (const key of [b.key(SLOT.next), "NEW_CHAT", "RECOVERY_CONTACT_0123456789ABCDEF", recoveryContactSecretKey(a.org.tenant, a.cast.person, 10), recoveryContactSecretKey(a.org.tenant, "annen-person", 1)]) {
      await expect(raw(a.org.tenant, a.cast.person, key), key).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contacts_key_ck") });
    }
    // leseren: en rad som er tuklet med (CHECK av) og peker på en ANNEN persons navn gir contact_invalid og leseren spørres ALDRI
    const reads: string[] = [];
    const spying = { read: (path: string, key: string) => { reads.push(`${path}|${key}`); return a.secrets.read(path, key); } };
    const source = new PgRecoveryContactSource({ pool: app, channel: new EnvAlertChannelConfigSource(channelEnv()), secrets: spying });
    const victim = await scene();
    const tampered = `rcn-${crypto.randomUUID()}`;
    await admin.query("ALTER TABLE recovery_contacts DROP CONSTRAINT recovery_contacts_key_ck");
    try {
      await admin.query(
        "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test')", [victim.org.tenant, tampered, victim.cast.person, CONTACT_PATH, a.key(SLOT.old)]
      );
      await admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE contact_id = $1", [tampered]);
      expect(await source.forPerson(victim.org.tenant, victim.cast.person, "subject")).toEqual({ status: "unavailable", code: "contact_invalid" });
      expect(reads).toEqual([]);
    } finally {
      await admin.query("UPDATE recovery_contacts SET state = 'removed' WHERE contact_id = $1", [tampered]);
      await admin.query("ALTER TABLE recovery_contacts ADD CONSTRAINT recovery_contacts_key_ck CHECK (jarvis_recovery_contact_key_ok(tenant_id, person_id, secret_key)) NOT VALID");
    }
  });

  it("tjenesten registrerer kun avledede navn (en annen persons navn, et fritt navn og plass 10 er input_invalid FØR noe leses), og en kontakt under et bytte får en EGEN plass slik at den gamle beholder sin verdi", async () => {
    const s = await scene({ existing: true });
    const reads: string[] = [];
    const spying = { read: (path: string, key: string) => { reads.push(key); return s.secrets.read(path, key); } };
    const channel = new EnvAlertChannelConfigSource(channelEnv());
    const service = new RecoveryContactService({ pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: s.transport } }), secrets: spying, channel });
    const attempt = (key: string) => service.register({ tenant_id: s.org.tenant, person_id: s.cast.person, kind: "telegram", secret_path: CONTACT_PATH, secret_key: key, actor_ref: "system:test" });
    for (const key of ["OLD_CHAT", recoveryContactSecretKey(s.org.tenant, "annen-person"), recoveryContactSecretKey(s.org.tenant, s.cast.person, 10)]) expect(await attempt(key), key).toEqual({ ok: false, code: "input_invalid" });
    expect(reads).toEqual([]);
    const out = await attempt(s.key(SLOT.next));
    expect(out).toMatchObject({ ok: true, state: "pending_change" });
    // det er den GAMLE kontaktens verdi (plass 0) som ble varslet, ikke den nye
    expect(s.transport.textsTo(OLD_CHAT)).toHaveLength(1);
    expect(s.transport.textsTo(NEW_CHAT)).toEqual([]);
    expect(reads).toContain(s.key(SLOT.old));
  });
});
