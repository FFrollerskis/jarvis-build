import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, RECOVERY_CANCEL_TOKEN_RE, RECOVERY_CONTACT_TEST_CODE_RE } from "@jarvis/contracts";
import { EnvAlertChannelConfigSource, PgRecoveryContactSource, RecoveryContactService, RecoveryNotifier, newContactTestCode } from "@jarvis/core";
import { FakeRecoverySecretReader, FakeRecoveryTransport, RecordingRecoverySignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { newSigningCast, type SigningCast } from "./support/wpmc4a-db.ts";
import { addActiveContact, auditOf, shiftContactActivation } from "./support/wpmc4b-db.ts";
import { BOT_CREDENTIAL, CONTACT_PATH, channelEnv } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b K6 (§11.2): gjenopprettingskontakter mot EKTE Postgres (runtime-rollen, RLS). Pekeren er den eneste kontaktinformasjonen i databasen; en kontakt testes med en bekreftet engangskode før bruk; å ENDRE en kontakt er en høyrisikohandling (24 timers nedkjøling fra
 * databasens klokke, den GAMLE kontakten varsles med en engangskode for å avbryte, og et bytte som ikke kan varsles avvises). Kontaktbytte-angrepet: en angriper som bytter kontakten rett før en recovery får ikke de nye varslene før nedkjølingen er utløpt.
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

interface Scene {
  cast: SigningCast;
  org: Org;
  transport: FakeRecoveryTransport;
  secrets: FakeRecoverySecretReader;
  sink: RecordingRecoverySignalSink;
  service: RecoveryContactService;
  source: PgRecoveryContactSource;
  oldContact: string | null;
}

async function scene(opts: { existing?: boolean; platform?: boolean } = {}): Promise<Scene> {
  const cast = await newSigningCast(db, "mc4bct");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: null } });
  const secrets = new FakeRecoverySecretReader();
  let oldContact: string | null = null;
  if (opts.existing === true) {
    oldContact = await addActiveContact(db, org.tenant, cast.person, "telegram", CONTACT_PATH, "OLD_CHAT");
    secrets.set(CONTACT_PATH, "OLD_CHAT", OLD_CHAT);
  }
  secrets.set(CONTACT_PATH, "NEW_CHAT", NEW_CHAT);
  secrets.set(CONTACT_PATH, "ATTACKER_CHAT", ATTACKER_CHAT);
  secrets.set(CONTACT_PATH, "SMS_NUMBER", FAKE_SMS_NUMBER);
  const channel = new EnvAlertChannelConfigSource(opts.platform === false ? {} : channelEnv());
  const transport = new FakeRecoveryTransport();
  const sink = new RecordingRecoverySignalSink();
  const notifier = new RecoveryNotifier({ channel, transports: { telegram: transport } });
  return {
    cast, org, transport, secrets, sink, oldContact,
    service: new RecoveryContactService({ pool: app, notifier, secrets, channel, signals: sink }),
    source: new PgRecoveryContactSource({ pool: app, channel, secrets })
  };
}

const reg = (s: Scene, over: Partial<{ kind: "sms" | "telegram"; key: string; path: string; actor: string }> = {}) =>
  s.service.register({ tenant_id: s.org.tenant, person_id: s.cast.person, kind: over.kind ?? "telegram", secret_path: over.path ?? CONTACT_PATH, secret_key: over.key ?? "NEW_CHAT", actor_ref: over.actor ?? `person:${s.cast.person}` });
const contactRow = async (tenant: string, id: string) => (await admin.query("SELECT * FROM recovery_contacts WHERE tenant_id = $1 AND contact_id = $2", [tenant, id])).rows[0] as Record<string, unknown>;
const lastCode = (s: Scene, chat: string): string => /bekreftelseskode: ([0-9A-Z]{10})/.exec(s.transport.textsTo(chat).at(-1) ?? "")?.[1] ?? "";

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
    expect(await contactRow(s.org.tenant, out.contact_id)).toMatchObject({ state: "active", secret_path: CONTACT_PATH, secret_key: "NEW_CHAT" });
    expect((await contactRow(s.org.tenant, out.contact_id))["test_confirmed_at"]).not.toBeNull();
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
    await admin.query("UPDATE recovery_contacts SET test_sent_at = clock_timestamp() - interval '15 minutes 5 seconds' WHERE contact_id = $1", [out.contact_id]);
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
    for (const bad of [{ kind: "email" as never }, { path: "ikke-en-sti" }, { path: "/a/../b" }, { key: "lowercase" }, { key: "AB" }, { actor: "Free Text Name" }, { actor: "person:" }]) {
      expect(await reg(s, bad), JSON.stringify(bad)).toEqual({ ok: false, code: "input_invalid" });
    }
    expect(await reg(s, { key: "FINNES_IKKE" })).toEqual({ ok: false, code: "contact_unreadable" });
    s.secrets.set(CONTACT_PATH, "BAD_SHAPE", "ikke-en-chat-id");
    expect(await reg(s, { key: "BAD_SHAPE" })).toEqual({ ok: false, code: "contact_unreadable" });
    s.secrets.unavailableFor.add(`${CONTACT_PATH}|NEW_CHAT`);
    expect(await reg(s)).toEqual({ ok: false, code: "contact_unreadable" });
    s.secrets.unavailableFor.clear();
    expect(await reg(s, { kind: "sms", key: "SMS_NUMBER" })).toEqual({ ok: false, code: "channel_kind_mismatch" });
    const noChannel = await scene({ platform: false });
    expect(await reg(noChannel)).toEqual({ ok: false, code: "channel_unavailable" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_contacts WHERE tenant_id = $1", [s.org.tenant])).rows[0].n).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_contacts WHERE tenant_id = $1", [noChannel.org.tenant])).rows[0].n).toBe(0);
  });

  it("høyst én ventende kontakt per person (unik indeks): en andre registrering gir pending_exists; en ukjent eller ikke-ventende kontakt kan ikke testes", async () => {
    const s = await scene();
    const first = await reg(s);
    expect(first.ok).toBe(true);
    expect(await reg(s, { key: "ATTACKER_CHAT" })).toEqual({ ok: false, code: "pending_exists" });
    expect(await s.service.sendTest(s.org.tenant, "rcn-00000000-0000-0000-0000-000000000000")).toEqual({ ok: false, code: "not_found" });
    expect(await s.service.sendTest("T-ugyldig", "rcn-x")).toEqual({ ok: false, code: "not_found" });
    expect(await s.service.confirmTest("T-ugyldig", "rcn-x", "0123456789")).toEqual({ ok: false, code: "not_found" });
    expect(await s.service.confirmTest(s.org.tenant, "rcn-00000000-0000-0000-0000-000000000000", "0123456789")).toEqual({ ok: false, code: "not_found" });
    if (first.ok) expect(await s.service.remove(s.org.tenant, first.contact_id)).toEqual({ ok: true });
    expect(await reg(s, { key: "ATTACKER_CHAT" })).toMatchObject({ ok: true });
  });

  it("en test som ikke kan leveres er send_failed (aldri stille), og kontakten forblir ventende", async () => {
    const s = await scene();
    const out = await reg(s);
    if (!out.ok) throw new Error("forventet ok");
    s.transport.failures.set(NEW_CHAT, "transport_rejected");
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: false, code: "send_failed" });
    expect((await contactRow(s.org.tenant, out.contact_id))["state"]).toBe("pending_test");
    s.secrets.unavailableFor.add(`${CONTACT_PATH}|NEW_CHAT`);
    expect(await s.service.sendTest(s.org.tenant, out.contact_id)).toEqual({ ok: false, code: "contact_unreadable" });
  });
});

describe("B: å endre en kontakt er en høyrisikohandling (24 t nedkjøling, varsel til den GAMLE)", () => {
  it("bytte: den nye blir pending_change (aktiveres tidligst 24 t frem på DATABASENS klokke), den GAMLE får en melding med engangskode (kun hash lagres), og den gamle er FORTSATT den aktive kontakten", async () => {
    const s = await scene({ existing: true });
    const out = await reg(s);
    expect(out).toMatchObject({ ok: true, state: "pending_change" });
    if (!out.ok) return;
    const row = await contactRow(s.org.tenant, out.contact_id);
    expect(row).toMatchObject({ state: "pending_change", supersedes_contact_id: s.oldContact });
    const left = (await admin.query("SELECT EXTRACT(EPOCH FROM (activate_after - clock_timestamp()))::float8 AS s FROM recovery_contacts WHERE contact_id = $1", [out.contact_id])).rows[0].s as number;
    expect(left).toBeGreaterThan(86_400 - 10);
    expect(left).toBeLessThanOrEqual(86_400);
    const texts = s.transport.textsTo(OLD_CHAT);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("KONTAKT ENDRES");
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
    expect(await s.service.tick()).toEqual({ activated: 0 });
    await shiftContactActivation(db, s.org.tenant, out.contact_id, 60);
    expect(await s.service.tick()).toEqual({ activated: 0 });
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
    const out = await reg(s, { key: "ATTACKER_CHAT" });
    if (!out.ok) throw new Error("forventet ok");
    const token = /avbryt-kode: (rct_[0-9a-f]{48})/.exec(s.transport.textsTo(OLD_CHAT)[0] ?? "")?.[1] ?? "";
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
    const out = await reg(s, { key: "ATTACKER_CHAT", actor: "system:angriper" });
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
    const rows = (await admin.query("SELECT state FROM recovery_contacts WHERE tenant_id = $1 ORDER BY created_at", [failing.org.tenant])).rows as Array<{ state: string }>;
    expect(rows.map((r) => r.state)).toEqual(["active", "removed"]);
    const unreadable = await scene({ existing: true });
    unreadable.secrets.values.delete(`${CONTACT_PATH}|OLD_CHAT`);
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
    const token = /avbryt-kode: (rct_[0-9a-f]{48})/.exec(s.transport.textsTo(OLD_CHAT)[0] ?? "")?.[1] ?? "";
    expect(stores).not.toContain(token);
  });

  it("kontakter er tenant-skopet (RLS): en annen tenant ser ikke kontaktene, og en kontakt kan ikke aktiveres eller fjernes fra en annen tenant", async () => {
    const a = await scene({ existing: true });
    const b = await scene({ existing: true });
    expect(await b.service.remove(b.org.tenant, a.oldContact as string)).toEqual({ ok: false });
    expect(await a.service.sendTest(b.org.tenant, a.oldContact as string)).toEqual({ ok: false, code: "not_found" });
    expect((await contactRow(a.org.tenant, a.oldContact as string))["state"]).toBe("active");
  });
});
