import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { IdentityProviderLinkService, approvalRefOf, subjectRef } from "@jarvis/core";
import { P_BIZ, P_MEMBER, P_OUTSIDER, P_OWNER, T_BIZ, T_OWNER, startMc1aDb, type Mc1aDb } from "./support/mc1a-db.ts";

/**
 * WP-MC1a K4: `IdentityProviderLinkService` mot ekte Postgres (runtime-rollen). Det som bevises er REGLENE rundt koblingen (D-MC-26): opprettelse kun med signert enhetsøkt OG autorisasjon, aldri automatisk, aldri via e-post,
 * (issuer, subject) kan aldri koples om til en annen person (heller ikke etter revokering) eller på tvers av tenants, hver avgjørelse er revidert uten rå subject, og `resolve` er issuer-skopet og fail-closed.
 */
let db: Mc1aDb;
const ISSUER = "https://idp.example.test";
const OTHER_ISSUER = "https://other-idp.example.test";

const actor = (over: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: P_OWNER, tenant_id: T_OWNER, memory_space_id: "business", session_id: "sess-1", device_id: "dev-1", channel: "web", auth_strength: "signed", ...over
});
const OWNER_ONLY = (a: IdentityContext): boolean => a.person_id === P_OWNER;

let service: IdentityProviderLinkService;
beforeAll(async () => {
  db = await startMc1aDb("mc1a-links");
  service = new IdentityProviderLinkService(db.app, { authorize: (a) => OWNER_ONLY(a) });
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

const auditRows = async (type?: string): Promise<Array<{ type: string; decision: string | null; reason: string | null; person_id: string; tenant_id: string; payload: Record<string, unknown> }>> =>
  (await db.admin.query(`SELECT type, decision, reason, person_id, tenant_id, payload FROM audit_events WHERE type LIKE 'idp_link%' ${type ? "AND type = $1" : ""} ORDER BY audit_id`, type ? [type] : [])).rows;
const linkCount = async (): Promise<number> => (await db.admin.query("SELECT count(*)::int AS n FROM identity_provider_links")).rows[0].n;

describe("opprettelse: signert økt + autorisasjon, aldri automatisk", () => {
  it("en signert, autorisert eier kan koble et medlem; raden er aktiv; approval_ref kommer fra den verifiserte aktøren; revisjon uten rå subject", async () => {
    const before = await linkCount();
    const result = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-member" });
    expect(result).toMatchObject({ ok: true, outcome: "created", link: { person_id: P_MEMBER, tenant_id: T_OWNER, issuer: ISSUER, subject: "sub-member", status: "active", linked_by: P_OWNER, approval_ref: "session:sess-1:dev-1" } });
    expect(await linkCount()).toBe(before + 1);
    const rows = await auditRows("idp_link_created");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", tenant_id: T_OWNER, person_id: P_OWNER });
    expect(rows[0]!.payload).toMatchObject({ target_person_id: P_MEMBER, issuer: ISSUER, subject_ref: subjectRef(ISSUER, "sub-member"), approval_ref: approvalRefOf(actor()) });
    expect(JSON.stringify(rows[0]!.payload)).not.toContain("sub-member");
  });

  it("en aktør som IKKE er signert (active/passive: OIDC-/Telegram-styrke) kan aldri opprette en kobling - ingen rad, revidert avvisning", async () => {
    const before = await linkCount();
    for (const strength of ["active", "passive"] as const) {
      expect(await service.createLink(actor({ auth_strength: strength }), { person_id: P_MEMBER, issuer: ISSUER, subject: `sub-weak-${strength}` })).toEqual({ ok: false, reason: "step_up_required" });
    }
    expect(await linkCount()).toBe(before);
    const denied = (await auditRows("idp_link_denied")).filter((r) => r.reason === "step_up_required");
    expect(denied.length).toBeGreaterThanOrEqual(2);
    expect(denied.every((r) => r.decision === "DENY")).toBe(true);
  });

  it("signert, men uten autorisasjon (annen person, og en authorizer som kaster) = avvist; fail closed", async () => {
    const before = await linkCount();
    expect(await service.createLink(actor({ person_id: P_MEMBER }), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-self-service" })).toEqual({ ok: false, reason: "not_authorized" });
    const throwing = new IdentityProviderLinkService(db.app, { authorize: () => { throw new Error("boom"); } });
    expect(await throwing.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-throws" })).toEqual({ ok: false, reason: "not_authorized" });
    const rejecting = new IdentityProviderLinkService(db.app, { authorize: async () => Promise.reject(new Error("boom")) });
    expect(await rejecting.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-rejects" })).toEqual({ ok: false, reason: "not_authorized" });
    const falsy = new IdentityProviderLinkService(db.app, { authorize: () => "yes" as unknown as boolean });
    expect(await falsy.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-truthy" })).toEqual({ ok: false, reason: "not_authorized" });
    expect(await linkCount()).toBe(before);
  });

  it("personen må ha medlemskap i aktørens tenant: en person i en annen tenant og en ukjent person avvises", async () => {
    expect(await service.createLink(actor(), { person_id: P_BIZ, issuer: ISSUER, subject: "sub-biz" })).toEqual({ ok: false, reason: "membership_missing" });
    expect(await service.createLink(actor(), { person_id: P_OUTSIDER, issuer: ISSUER, subject: "sub-outsider" })).toEqual({ ok: false, reason: "membership_missing" });
    expect(await service.createLink(actor(), { person_id: "p-nobody", issuer: ISSUER, subject: "sub-nobody" })).toEqual({ ok: false, reason: "membership_missing" });
  });

  it("samme kobling to ganger er idempotent (unchanged, ingen ny rad); en annen person for samme (issuer, subject) avvises", async () => {
    const before = await linkCount();
    const again = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-member" });
    expect(again).toMatchObject({ ok: true, outcome: "unchanged" });
    expect(await linkCount()).toBe(before);
    expect(await service.createLink(actor(), { person_id: P_OWNER, issuer: ISSUER, subject: "sub-member" })).toEqual({ ok: false, reason: "subject_linked_to_other_person" });
  });

  it("samme subject hos en ANNEN utsteder er en annen identitet (subject er kun unikt sammen med issuer)", async () => {
    const result = await service.createLink(actor(), { person_id: P_OWNER, issuer: OTHER_ISSUER, subject: "sub-member" });
    expect(result).toMatchObject({ ok: true, outcome: "created", link: { person_id: P_OWNER, issuer: OTHER_ISSUER } });
  });

  it("(issuer, subject) som allerede er koblet i en ANNEN tenant kan ikke kobles her (subject_linked_elsewhere), og transaksjonen avbrytes ikke", async () => {
    const bizService = new IdentityProviderLinkService(db.app, { authorize: (a) => a.person_id === P_BIZ });
    const bizActor = actor({ person_id: P_BIZ, tenant_id: T_BIZ, session_id: "sess-b", device_id: "dev-b" });
    expect(await bizService.createLink(bizActor, { person_id: P_BIZ, issuer: ISSUER, subject: "sub-biz-1" })).toMatchObject({ ok: true, outcome: "created" });
    const result = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-biz-1" });
    expect(result).toEqual({ ok: false, reason: "subject_linked_elsewhere" });
  });

  it("ugyldig input (tom/for lang/kontrolltegn/omsluttende mellomrom i subject, tom issuer/person) avvises uten DB-skriving", async () => {
    const before = await linkCount();
    const bad = [
      { person_id: P_MEMBER, issuer: ISSUER, subject: "" }, { person_id: P_MEMBER, issuer: ISSUER, subject: "x".repeat(256) }, { person_id: P_MEMBER, issuer: ISSUER, subject: "a\u0000b" },
      { person_id: P_MEMBER, issuer: ISSUER, subject: " padded" }, { person_id: P_MEMBER, issuer: ISSUER, subject: "padded " }, { person_id: P_MEMBER, issuer: "", subject: "s" },
      { person_id: "", issuer: ISSUER, subject: "s" }, { person_id: P_MEMBER, issuer: "i".repeat(513), subject: "s" }, { person_id: 7 as unknown as string, issuer: ISSUER, subject: "s" }
    ];
    for (const input of bad) expect(await service.createLink(actor(), input), JSON.stringify(input).slice(0, 60)).toEqual({ ok: false, reason: "invalid_input" });
    expect(await linkCount()).toBe(before);
  });

  it("B-L1: kontrolltegn (NUL, tab, linjeskift, ESC, DEL) i person_id, issuer, link_id, reason og listens person avvises som invalid_input - revidert uten tekst - og gir aldri en databasefeil (tidligere 500: Postgres kan ikke lagre NUL)", async () => {
    const CONTROL = [String.fromCodePoint(0), "\t", "\n", String.fromCodePoint(0x1b), String.fromCodePoint(0x7f)];
    const before = await linkCount();
    const mark = (await db.admin.query("SELECT COALESCE(max(audit_id), 0)::int AS m FROM audit_events")).rows[0].m as number;
    let calls = 0;
    for (const ch of CONTROL) {
      const label = JSON.stringify(ch);
      expect(await service.createLink(actor(), { person_id: `p${ch}x`, issuer: ISSUER, subject: "sub-ctrl" }), `person_id ${label}`).toEqual({ ok: false, reason: "invalid_input" });
      expect(await service.createLink(actor(), { person_id: P_MEMBER, issuer: `${ISSUER}${ch}`, subject: "sub-ctrl" }), `issuer ${label}`).toEqual({ ok: false, reason: "invalid_input" });
      expect(await service.revokeLink(actor(), { link_id: "idpl_00000000", reason: `lost${ch}device` }), `reason ${label}`).toEqual({ ok: false, reason: "invalid_input" });
      expect(await service.revokeLink(actor(), { link_id: `idpl_0000${ch}0000`, reason: "lost device" }), `link_id ${label}`).toEqual({ ok: false, reason: "invalid_input" });
      expect(await service.listForPerson(actor(), `p${ch}x`), `list ${label}`).toEqual({ ok: false, reason: "invalid_input" });
      calls += 5;
    }
    // resolve (pre-auth, kalles med utstederen fra konfigurasjonen) kaster aldri en databasefeil for en ugyldig utsteder: den svarer «ingen kobling»
    for (const ch of CONTROL) expect(await service.resolve(`${ISSUER}${ch}`, "sub-ctrl"), JSON.stringify(ch)).toBeNull();
    expect(await linkCount()).toBe(before);
    const denials = (await db.admin.query("SELECT decision, reason, tenant_id, payload FROM audit_events WHERE audit_id > $1 AND type = 'idp_link_denied' ORDER BY audit_id", [mark])).rows as Array<{ decision: string; reason: string; tenant_id: string; payload: Record<string, unknown> }>;
    expect(denials).toHaveLength(calls);
    for (const d of denials) {
      expect(d).toMatchObject({ decision: "DENY", reason: "invalid_input", tenant_id: T_OWNER });
      // lukket kode, ingen tekst: nyttelasten bærer kun handlingen (aldri feltverdien, linkId, begrunnelsen eller personen)
      expect(Object.keys(d.payload)).toEqual(["action"]);
    }
  });

  it("B-L1: kontrolltegn i begrunnelsen avvises, men en ren begrunnelse (også med omsluttende mellomrom) virker fortsatt, og lengdegrensene (1..200) er uendret", async () => {
    expect(await service.revokeLink(actor(), { link_id: "idpl_00000000", reason: "   " })).toEqual({ ok: false, reason: "invalid_input" });
    expect(await service.revokeLink(actor(), { link_id: "idpl_00000000", reason: "x".repeat(201) })).toEqual({ ok: false, reason: "invalid_input" });
    // gyldig form, men ukjent id: når validering (not_found), ikke invalid_input
    expect(await service.revokeLink(actor(), { link_id: "idpl_00000000", reason: "  lost device  " })).toEqual({ ok: false, reason: "not_found" });
    expect(await service.revokeLink(actor(), { link_id: "idpl_00000000", reason: "x".repeat(200) })).toEqual({ ok: false, reason: "not_found" });
  });

  it("e-post brukes aldri: en e-postlignende subject kobler kun nøyaktig det oppgitte paret - og ingen kode slår opp person via e-post/visningsnavn", async () => {
    const result = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "member@example.test" });
    expect(result).toMatchObject({ ok: true, link: { subject: "member@example.test", person_id: P_MEMBER } });
    // et bevis med samme e-post hos en ANNEN utsteder, eller med e-post som `subject` av en annen person, løses ikke til noen
    expect(await service.resolve(OTHER_ISSUER, "member@example.test")).toBeNull();
    expect(await service.resolve(ISSUER, "Member Person")).toBeNull();
  });
});

describe("revokering og reaktivering (tombstones)", () => {
  it("revokering gjør koblingen ikke-løsbar (resolve = null), beholder raden og revideres; idempotent (andre gang = not_found)", async () => {
    const created = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-revoke" });
    if (!created.ok) throw new Error("create failed");
    expect(await service.resolve(ISSUER, "sub-revoke")).toMatchObject({ person_id: P_MEMBER, tenant_id: T_OWNER });
    const revoked = await service.revokeLink(actor(), { link_id: created.link.link_id, reason: "lost device" });
    expect(revoked).toMatchObject({ ok: true, link: { status: "revoked", revoked_by: P_OWNER, revoke_reason: "lost device" } });
    expect(await service.resolve(ISSUER, "sub-revoke")).toBeNull();
    expect((await db.admin.query("SELECT status FROM identity_provider_links WHERE link_id = $1", [created.link.link_id])).rows[0].status).toBe("revoked");
    expect(await service.revokeLink(actor(), { link_id: created.link.link_id, reason: "again" })).toEqual({ ok: false, reason: "not_found" });
    const audit = await auditRows("idp_link_revoked");
    expect(audit.at(-1)!.payload).toMatchObject({ link_id: created.link.link_id, subject_ref: subjectRef(ISSUER, "sub-revoke") });
    expect(JSON.stringify(audit.at(-1)!.payload)).not.toContain("sub-revoke");
  });

  it("begrunnelsen er eierens FRITEKST og skannes før den lagres (WP-SEC2 K7e): en hemmelighetslignende verdi ligger aldri rå i `revoke_reason`, ellers er teksten uendret", async () => {
    const created = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-revoke-secret" });
    if (!created.ok) throw new Error("create failed");
    const token = ["gh", "p_", "Q".repeat(36)].join("");
    const revoked = await service.revokeLink(actor(), { link_id: created.link.link_id, reason: `lost device, token ${token} was pasted` });
    if (!revoked.ok) throw new Error("revoke failed");
    const row = (await db.admin.query("SELECT revoke_reason FROM identity_provider_links WHERE link_id = $1", [created.link.link_id])).rows[0] as { revoke_reason: string };
    expect(row.revoke_reason).not.toContain(token);
    expect(row.revoke_reason).toContain("lost device");
    expect(row.revoke_reason).toMatch(/REDACTED/);
    expect(revoked.link.revoke_reason).toBe(row.revoke_reason);
    expect(row.revoke_reason.length).toBeLessThanOrEqual(200);
    // ordinær tekst går uendret gjennom (ingen over-redigering)
    const plain = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-revoke-plain" });
    if (!plain.ok) throw new Error("create failed");
    const done = await service.revokeLink(actor(), { link_id: plain.link.link_id, reason: "  device lost on the train, replaced  " });
    expect(done).toMatchObject({ ok: true, link: { revoke_reason: "device lost on the train, replaced" } });
  });

  it("samme person kan reaktivere (ny signert økt i approval_ref); en ANNEN person kan aldri overta en revokert (issuer, subject)", async () => {
    const created = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-recycle" });
    if (!created.ok) throw new Error("create failed");
    await service.revokeLink(actor(), { link_id: created.link.link_id, reason: "rotated" });
    expect(await service.createLink(actor(), { person_id: P_OWNER, issuer: ISSUER, subject: "sub-recycle" })).toEqual({ ok: false, reason: "subject_linked_to_other_person" });
    const revived = await service.createLink(actor({ session_id: "sess-2", device_id: "dev-2" }), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-recycle" });
    expect(revived).toMatchObject({ ok: true, outcome: "reactivated", link: { status: "active", approval_ref: "session:sess-2:dev-2", revoked_at: null, revoked_by: null, revoke_reason: null } });
    expect(await service.resolve(ISSUER, "sub-recycle")).toMatchObject({ person_id: P_MEMBER });
    expect((await auditRows("idp_link_reactivated")).length).toBeGreaterThanOrEqual(1);
  });

  it("revokering krever autorisasjon og minst active (passive avvises), ukjente/ugyldige id-er avvises, og en annen tenants kobling er usynlig", async () => {
    const created = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-revoke-auth" });
    if (!created.ok) throw new Error("create failed");
    expect(await service.revokeLink(actor({ auth_strength: "passive" }), { link_id: created.link.link_id, reason: "x" })).toEqual({ ok: false, reason: "step_up_required" });
    expect(await service.revokeLink(actor({ person_id: P_MEMBER }), { link_id: created.link.link_id, reason: "x" })).toEqual({ ok: false, reason: "not_authorized" });
    expect(await service.revokeLink(actor(), { link_id: "does-not-exist-1", reason: "x" })).toEqual({ ok: false, reason: "not_found" });
    expect(await service.revokeLink(actor(), { link_id: "short", reason: "x" })).toEqual({ ok: false, reason: "invalid_input" });
    expect(await service.revokeLink(actor(), { link_id: created.link.link_id, reason: "" })).toEqual({ ok: false, reason: "invalid_input" });
    const bizService = new IdentityProviderLinkService(db.app, { authorize: () => true });
    expect(await bizService.revokeLink(actor({ person_id: P_BIZ, tenant_id: T_BIZ }), { link_id: created.link.link_id, reason: "cross tenant" })).toEqual({ ok: false, reason: "not_found" });
    expect(await service.resolve(ISSUER, "sub-revoke-auth")).toMatchObject({ link_id: created.link.link_id });
    // risikoreduserende: en aktiv (ikke signert) økt kan revokere
    expect(await service.revokeLink(actor({ auth_strength: "active" }), { link_id: created.link.link_id, reason: "emergency" })).toMatchObject({ ok: true });
  });
});

describe("resolve: pre-auth oppslag på tvers av tenants", () => {
  it("finner en aktiv kobling uansett hvilken tenant den ligger i, og gir kun id-ene", async () => {
    expect(await service.resolve(ISSUER, "sub-biz-1")).toEqual({ link_id: expect.any(String), tenant_id: T_BIZ, person_id: P_BIZ });
    expect(await service.resolve(ISSUER, "sub-member")).toEqual({ link_id: expect.any(String), tenant_id: T_OWNER, person_id: P_MEMBER });
  });

  it("er issuer-skopet, eksakt og aldri et prefiks/likhet: ukjent subject, annen issuer, store/små bokstaver, tom og ugyldig input gir null", async () => {
    for (const [issuer, subject] of [[ISSUER, "unknown"], [OTHER_ISSUER, "sub-biz-1"], [ISSUER, "SUB-MEMBER"], [ISSUER, "sub-memb"], [`${ISSUER}/`, "sub-member"], [ISSUER, ""], ["", "sub-member"], [ISSUER, "sub-member "], [ISSUER, "%"], [ISSUER, "sub-%"]] as const) {
      expect(await service.resolve(issuer, subject), `${issuer} ${subject}`).toBeNull();
    }
  });

  it("er fail closed: en databasefeil kastes (aldri tolket som «ingen kobling»)", async () => {
    const broken = new IdentityProviderLinkService({ query: async () => { throw new Error("db down"); }, connect: async () => { throw new Error("db down"); } } as never, { authorize: () => true });
    await expect(broken.resolve(ISSUER, "sub-member")).rejects.toThrow();
  });

  it("revokert/medlemskap fjernet gir null (kaskade): fjernes medlemskapet, er koblingen borte", async () => {
    const created = await service.createLink(actor(), { person_id: P_MEMBER, issuer: ISSUER, subject: "sub-membership-gone" });
    if (!created.ok) throw new Error("create failed");
    await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ('p-temp', 'Temp') ON CONFLICT DO NOTHING");
    await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-temp', $1)", [T_OWNER]);
    const temp = await service.createLink(actor(), { person_id: "p-temp", issuer: ISSUER, subject: "sub-temp" });
    expect(temp).toMatchObject({ ok: true });
    await db.admin.query("DELETE FROM person_tenants WHERE person_id = 'p-temp' AND tenant_id = $1", [T_OWNER]);
    expect(await service.resolve(ISSUER, "sub-temp")).toBeNull();
  });

  it("listForPerson: kun autorisert, kun egen tenants koblinger", async () => {
    const listed = await service.listForPerson(actor(), P_MEMBER);
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.links.every((l) => l.person_id === P_MEMBER && l.tenant_id === T_OWNER)).toBe(true);
    expect(await service.listForPerson(actor({ person_id: P_MEMBER }), P_MEMBER)).toEqual({ ok: false, reason: "not_authorized" });
    expect(await service.listForPerson(actor(), "")).toEqual({ ok: false, reason: "invalid_input" });
  });
});

describe("revisjon er ren", () => {
  it("ingen revisjonsrad for koblinger inneholder en rå subject, og alle har en lukket årsakskode", async () => {
    const rows = await auditRows();
    expect(rows.length).toBeGreaterThan(8);
    const subjects = ["sub-member", "sub-biz-1", "sub-revoke", "sub-recycle", "sub-temp", "member@example.test", "sub-membership-gone"];
    for (const row of rows) {
      const text = JSON.stringify(row);
      for (const s of subjects) expect(text, `${row.type}:${s}`).not.toContain(s);
      if (row.decision === "DENY") expect(row.reason).toMatch(/^[a-z_]+$/);
    }
  });
});
