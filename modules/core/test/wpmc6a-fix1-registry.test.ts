import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionRegistryError, PgConnectionReader, ProviderVerificationError, decideFromRegistryRead, readRegistryForCall, type OrgWideRowOutcome } from "../src/index.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC6a fiksrunde 1: SKRIVESIDEN av registeret mot EKTE Postgres.
 *  - L1: aktivering avviser en verifisering med passert frist; bytte av secret_ref utløper en verifisert verifisering (egen hendelse, signal, revisjon).
 *  - L2: gjenopptakelse kontrollerer at secret_ref-et fortsatt er levende.
 *  - M1/D6a: `conflict` KUN for de navngitte unikhetsbruddene; alt annet (f.eks. `audit_events_pkey` etter en restore) bobler opp med kode og navn, aldri en verdi.
 *  - F1/F3: advarsler ved registrering/lenking, `readRegistryForCall`/`decideFromRegistryRead` (samme leser og regler som porten), `applyToOrg` med `observe`.
 *  - R-01/R-16: `consumed_at IS NULL` i `expireDependents` og `--mode`-filteret i `applyToOrg`.
 * Alt er sammensatt; ingen verdier som ligner hemmeligheter.
 */
let kit: ConnectionsKit;
const A = "tenant-a";
const B = "tenant-b";
let confSeq = 0;

const errorCode = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof ConnectionRegistryError ? e.code : e instanceof ProviderVerificationError ? `pv:${e.code}` : `?:${(e as Error).message}`;
  }
};

const verifiedFor = (ms: number): { outcome: "verified"; expires_at: Date } => ({ outcome: "verified", expires_at: new Date(kit.clock.getTime() + ms) });

async function confirmation(tenant: string, person: string, tool: string, status: string, over: { consumed?: boolean; executed?: boolean } = {}): Promise<string> {
  const id = `conf-fix1-${++confSeq}-${tenant}`;
  await kit.db.admin.query(
    `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, status, expires_at, consumed_at, executed_at)
     VALUES ($1,$2,$3,$4,'send','fp','bh',$5,'{}'::jsonb,$6, now() + interval '5 minutes', $7, $8)`,
    [id, tenant, person, tool, `n-fix1-${confSeq}-${tenant}`, status, over.consumed === true ? new Date() : null, over.executed === true ? new Date() : null]
  );
  return id;
}
const confStatus = async (id: string): Promise<string> => (await kit.db.admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-fix1-registry", [A, B]);
}, 300_000);
afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("L1: verifiseringens levetid", () => {
  it("activate avviser en verifisering hvis frist har passert (sveipet har ikke gått ennå); kun eierens uttrykkelige allowUnverified (D-41) aktiverer uten gyldig verifisering", async () => {
    kit.clock = new Date();
    const ref = await kit.secretRef(A, "prod", "slack");
    const row = await kit.register({ secret_ref_id: ref });
    await kit.registry.recordVerification(A, row.connection_id, verifiedFor(3_600_000), ACTOR);
    kit.clock = new Date(kit.clock.getTime() + 2 * 3_600_000);
    expect(await errorCode(kit.registry.activate(A, row.connection_id, ACTOR))).toBe("not_verified");
    expect((await kit.registry.get(A, row.connection_id))!.status).toBe("pending");
    const forced = await kit.registry.activate(A, row.connection_id, ACTOR, { allowUnverified: true });
    expect(forced.row.status).toBe("active");
    expect((await kit.eventSummaries(row.connection_id, A)).slice(-1)).toEqual(["pending>active:activated:owner_decision"]);
    kit.clock = new Date();
  });

  it("activate godtar en verifisering som ennå ikke er utløpt, og en verifisering uten frist", async () => {
    kit.clock = new Date();
    const r1 = await kit.secretRef(A, "prod", "slack");
    const r2 = await kit.secretRef(A, "prod", "slack");
    const withExpiry = await kit.register({ secret_ref_id: r1 });
    const withoutExpiry = await kit.register({ secret_ref_id: r2 });
    await kit.registry.recordVerification(A, withExpiry.connection_id, verifiedFor(3_600_000), ACTOR);
    await kit.registry.recordVerification(A, withoutExpiry.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    expect((await kit.registry.activate(A, withExpiry.connection_id, ACTOR)).row.status).toBe("active");
    expect((await kit.registry.activate(A, withoutExpiry.connection_id, ACTOR)).row.status).toBe("active");
  });

  it("link: BYTTE av secret_ref på en verifisert tilkobling utløper verifiseringen i SAMME transaksjon (to hendelser, revisjon, signal); den må gjøres på nytt før aktivering", async () => {
    kit.clock = new Date();
    const r1 = await kit.secretRef(A, "prod", "slack");
    const r2 = await kit.secretRef(A, "prod", "slack");
    const row = await kit.register({ secret_ref_id: r1 });
    const id = row.connection_id;
    await kit.registry.recordVerification(A, id, { outcome: "verified", expires_at: null }, ACTOR);
    const sigBefore = kit.signals.ofKind("verification_expired").length;
    const res = await kit.registry.link(A, id, r2, ACTOR, "corr-l1");
    expect(res.changed).toBe(true);
    expect(res.row.secret_ref_id).toBe(r2);
    expect(res.row.verification_status).toBe("expired");
    expect((await kit.eventSummaries(id, A)).slice(-2)).toEqual(["pending>pending:linked:secret_ref_replaced", "pending>pending:verification_expired:verification_expired"]);
    const aud = (await kit.auditRows(A, "connection.linked")).filter((r) => r.payload["connection_id"] === id);
    expect(aud).toHaveLength(1);
    expect(aud[0]!.payload).toMatchObject({ replaced: true, verification_expired: true, secret_ref_id: r2 });
    expect(kit.signals.ofKind("verification_expired").length).toBe(sigBefore + 1);
    expect(kit.signals.ofKind("verification_expired").slice(-1)[0]).toMatchObject({ tenant_id: A, connection_id: id, code: "secret_ref_replaced" });
    expect(await errorCode(kit.registry.activate(A, id, ACTOR))).toBe("not_verified");
    await kit.registry.recordVerification(A, id, { outcome: "verified", expires_at: null }, ACTOR);
    expect((await kit.registry.activate(A, id, ACTOR)).row.status).toBe("active");
  });

  it("link: FØRSTE lenking (secret_ref_linked) og samme ref (no-op) rører ikke verifiseringen; BYTTE på en uverifisert tilkobling har ingenting å utløpe", async () => {
    kit.clock = new Date();
    const r1 = await kit.secretRef(A, "prod", "slack");
    const r2 = await kit.secretRef(A, "prod", "slack");
    const verifiedFirst = await kit.register({});
    await kit.registry.recordVerification(A, verifiedFirst.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    const first = await kit.registry.link(A, verifiedFirst.connection_id, r1, ACTOR);
    expect(first.changed).toBe(true);
    expect(first.row.verification_status).toBe("verified");
    expect((await kit.eventSummaries(verifiedFirst.connection_id, A)).slice(-1)).toEqual(["pending>pending:linked:secret_ref_linked"]);
    const same = await kit.registry.link(A, verifiedFirst.connection_id, r1, ACTOR);
    expect(same.changed).toBe(false);
    expect(same.row.verification_status).toBe("verified");
    const unverified = await kit.register({ secret_ref_id: r1 });
    const replaced = await kit.registry.link(A, unverified.connection_id, r2, ACTOR);
    expect(replaced.changed).toBe(true);
    expect(replaced.row.verification_status).toBe("unverified");
    expect((await kit.eventSummaries(unverified.connection_id, A)).slice(-1)).toEqual(["pending>pending:linked:secret_ref_replaced"]);
  });
});

describe("L2: gjenopptakelse kontrollerer secret_ref-et", () => {
  it("resume avvises med secret_ref_not_live når refet er tilbakekalt eller avviklet mens tilkoblingen var suspendert; ok igjen når det er levende (også rotation_required/rotating)", async () => {
    const row = await kit.active();
    const id = row.connection_id;
    await kit.registry.suspend(A, id, "owner_decision", ACTOR);
    const before = await kit.eventSummaries(id, A);
    for (const dead of ["revoked", "retired"]) {
      await kit.setSecretRefStatus(A, row.secret_ref_id!, dead);
      expect(await errorCode(kit.registry.resume(A, id, "owner_decision", ACTOR)), dead).toBe("secret_ref_not_live");
      expect((await kit.registry.get(A, id))!.status).toBe("suspended");
      expect(await kit.eventSummaries(id, A)).toEqual(before);
    }
    for (const live of ["rotation_required", "rotating", "active"]) {
      const probe = await kit.active();
      await kit.registry.suspend(A, probe.connection_id, "owner_decision", ACTOR);
      await kit.setSecretRefStatus(A, probe.secret_ref_id!, live);
      expect((await kit.registry.resume(A, probe.connection_id, "owner_decision", ACTOR)).row.status, live).toBe("active");
    }
    await kit.setSecretRefStatus(A, row.secret_ref_id!, "active");
    expect((await kit.registry.resume(A, id, "owner_decision", ACTOR)).row.status).toBe("active");
  });

  it("resume uten secret_ref (ai_provider) har ingenting å kontrollere", async () => {
    const row = await kit.registry.register(kit.regInput({ mode: "ai_provider", connector_id: "openai", data_class: "PUBLIC_OR_LOW_SENSITIVITY" }), ACTOR);
    await kit.registry.suspend(A, row.connection_id, "owner_decision", ACTOR);
    expect(row.secret_ref_id).toBeNull();
    expect((await kit.registry.resume(A, row.connection_id, "owner_decision", ACTOR)).row.status).toBe("pending");
  });
});

describe("M1/D6a: conflict kun for de navngitte unikhetsbruddene", () => {
  it("to registreringer med samme label og to levende delegerte for samme person er conflict", async () => {
    const label = kit.label();
    await kit.registry.register(kit.regInput({ account_label: label }), ACTOR);
    expect(await errorCode(kit.registry.register(kit.regInput({ account_label: label }), ACTOR))).toBe("conflict");
    const person = await kit.member(A);
    const delegated = (): Promise<unknown> => kit.registry.register(kit.regInput({ mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE", account_label: kit.label() }), ACTOR);
    await delegated();
    expect(await errorCode(delegated())).toBe("conflict");
  });

  it("andre unikhetsbrudd (audit_events_pkey etter en restore med sekvens bak radene) er IKKE conflict: kode og navn på begrensningen, aldri en verdi", async () => {
    await kit.providers.seedForOrganization(A, ["fix1m1"], ACTOR);
    const verification = (await kit.providers.list(A, { provider: "fix1m1" })).find((r) => r.kind === "legal")!.verification_id;
    const seqName = (await kit.db.admin.query("SELECT pg_get_serial_sequence('audit_events', 'audit_id') AS s")).rows[0].s as string;
    const max = Number((await kit.db.admin.query("SELECT COALESCE(max(audit_id), 1)::bigint AS m FROM audit_events")).rows[0].m);
    try {
      await kit.db.admin.query("SELECT setval($1, 1, false)", [seqName]);
      expect(await errorCode(kit.registry.register(kit.regInput({}), ACTOR))).toBe("?:connection_registry_db_error:23505:audit_events_pkey");
      expect(await errorCode(kit.providers.start(A, verification, ACTOR, null))).toBe("?:provider_verification_db_error:23505:audit_events_pkey");
    } finally {
      await kit.db.admin.query("SELECT setval($1, $2)", [seqName, max + 1000]);
    }
    // sekvensen er rettet igjen: begge tjenestene virker som før, og ingenting ble halvveis lagret
    expect((await kit.providers.start(A, verification, ACTOR, null)).row.status).toBe("pending");
  });

  it("mapDbError (registeret): kun de to navngitte indeksene er conflict; ukjent/uten navn/uvanlig navn gir en feil med KUN kode og et katalognavn", () => {
    const map = (err: unknown): unknown => {
      try {
        return (kit.registry as unknown as { mapDbError(e: unknown): unknown }).mapDbError(err);
      } catch (e) {
        return e;
      }
    };
    for (const constraint of ["service_connections_live_label_uq", "service_connections_live_delegated_uq"]) {
      const out = map({ code: "23505", constraint });
      expect(out).toBeInstanceOf(ConnectionRegistryError);
      expect((out as ConnectionRegistryError).code).toBe("conflict");
    }
    const other = map({ code: "23505", constraint: "audit_events_pkey", detail: "Key (audit_id)=(1) already exists." });
    expect(other).toBeInstanceOf(Error);
    expect(other).not.toBeInstanceOf(ConnectionRegistryError);
    expect((other as Error).message).toBe("connection_registry_db_error:23505:audit_events_pkey");
    expect((map({ code: "23505" }) as Error).message).toBe("connection_registry_db_error:23505:unknown");
    expect((map({ code: "23505", constraint: "x'; DROP TABLE y;--" }) as Error).message).toBe("connection_registry_db_error:23505:unknown");
    expect((map({ code: "23505", constraint: "a".repeat(64) }) as Error).message).toBe("connection_registry_db_error:23505:unknown");
    expect((map({ code: "23505", constraint: "A_Upper" }) as Error).message).toBe("connection_registry_db_error:23505:unknown");
  });

  it("mapDbError (leverandørverifisering): kun (tenant, provider, art)-unikheten er conflict; alt annet bobler opp med kode og navn", () => {
    const map = (err: unknown): unknown => {
      try {
        return (kit.providers as unknown as { mapDbError(e: unknown): unknown }).mapDbError(err);
      } catch (e) {
        return e;
      }
    };
    const named = map({ code: "23505", constraint: "provider_verifications_tenant_id_provider_kind_key" });
    expect(named).toBeInstanceOf(ProviderVerificationError);
    expect((named as ProviderVerificationError).code).toBe("conflict");
    const pk = map({ code: "23505", constraint: "provider_verifications_pkey" });
    expect(pk).not.toBeInstanceOf(ProviderVerificationError);
    expect((pk as Error).message).toBe("provider_verification_db_error:23505:provider_verifications_pkey");
    expect((map({ code: "23505", constraint: "audit_events_pkey" }) as Error).message).toBe("provider_verification_db_error:23505:audit_events_pkey");
    expect((map({ code: "23505" }) as Error).message).toBe("provider_verification_db_error:23505:unknown");
    expect((map({ code: "23505", constraint: "bad name;" }) as Error).message).toBe("provider_verification_db_error:23505:unknown");
  });
});

describe("F1/F3: advarsler, felles lesing og org-brede handlinger", () => {
  it("registerWithWarnings og link: en annen levende rad for samme (miljø, connector, modus) gir second_live_connection; en revoked/suspended rad gir connector_stopped_by_other_row (aldri en sperre)", async () => {
    const t = B;
    const first = await kit.register({ tenant_id: t, connector_id: "gmail", mode: "organization_owned" });
    const second = await kit.registry.registerWithWarnings(kit.regInput({ tenant_id: t, connector_id: "gmail", mode: "organization_owned" }), ACTOR);
    expect(second.row.status).toBe("pending");
    expect(second.warnings).toEqual([{ code: "second_live_connection", connection_ids: [first.connection_id] }]);
    await kit.registry.revoke(t, first.connection_id, "leak", ACTOR);
    const third = await kit.registry.registerWithWarnings(kit.regInput({ tenant_id: t, connector_id: "gmail", mode: "organization_owned" }), ACTOR);
    expect(third.warnings).toEqual([
      { code: "second_live_connection", connection_ids: [second.row.connection_id] }, { code: "connector_stopped_by_other_row", connection_ids: [first.connection_id] }
    ]);
    const ref = await kit.secretRef(t, "prod", "gmail");
    const linked = await kit.registry.link(t, third.row.connection_id, ref, ACTOR);
    expect(linked.warnings).toEqual(third.warnings);
    const same = await kit.registry.link(t, third.row.connection_id, ref, ACTOR);
    expect(same.changed).toBe(false);
    expect(same.warnings).toEqual([]);
    // register() (uten advarsler) gir fortsatt bare raden
    expect((await kit.registry.register(kit.regInput({ tenant_id: t, connector_id: "slack" }), ACTOR)).status).toBe("pending");
    // retired rader teller ikke
    await kit.registry.retire(t, first.connection_id, "owner_decision", ACTOR);
    const fourth = await kit.registry.registerWithWarnings(kit.regInput({ tenant_id: t, connector_id: "gmail", mode: "organization_owned" }), ACTOR);
    expect(fourth.warnings.map((w) => w.code)).toEqual(["second_live_connection"]);
    expect(fourth.warnings[0]!.connection_ids).toEqual([second.row.connection_id, third.row.connection_id].sort());
  });

  it("readRegistryForCall + decideFromRegistryRead: samme leser og regler som porten; override erstatter KUN raden med samme id (forhåndsvisning)", async () => {
    const t = A;
    const row = await kit.active({ tenant_id: t, connector_id: "stripe", mode: "restricted_finance", data_class: "SECRET_RESTRICTED" });
    const reader = new PgConnectionReader(kit.db.admin);
    const query = { tenant_id: t, environment: "prod" as const, connector_ids: ["stripe"], person_id: "person-preview" };
    const input = { person_id: "person-preview", now: new Date() };
    const live = await readRegistryForCall(reader, query);
    expect(live.candidates.map((c) => c.row.connection_id)).toEqual([row.connection_id]);
    expect(decideFromRegistryRead(live, { ...input, action_class: "B" })).toEqual({ kind: "allow", connection_ids: [row.connection_id] });
    const revoked = await readRegistryForCall(reader, { ...query, override: { ...row, status: "revoked" } });
    expect(decideFromRegistryRead(revoked, { ...input, action_class: "A" })).toEqual({ kind: "deny", code: "connection_revoked", connection_id: row.connection_id });
    expect(decideFromRegistryRead(revoked, { ...input, action_class: "B" })).toEqual({ kind: "deny", code: "connection_revoked", connection_id: row.connection_id });
    // en rad som ikke er blant kandidatene erstatter ingenting og legges ikke til
    const stranger = { ...row, connection_id: `conn_${kit.srefId().slice(5)}`, status: "revoked" as const };
    const untouched = await readRegistryForCall(reader, { ...query, override: stranger });
    expect(untouched.candidates.map((c) => c.row.connection_id)).toEqual([row.connection_id]);
    expect(decideFromRegistryRead(untouched, { ...input, action_class: "B" }).kind).toBe("allow");
    // ingen rad for connectoren: legacy
    const none = await readRegistryForCall(reader, { ...query, connector_ids: ["openai_images"] });
    expect(decideFromRegistryRead(none, { ...input, action_class: "B" })).toEqual({ kind: "legacy" });
  });

  it("applyToOrg: observe rapporterer utfallet per rad (kun de som treffer filteret), og en feil i observe stopper aldri løkka", async () => {
    const t = "tenant-obs";
    await kit.addTenant(t);
    const live1 = await kit.register({ tenant_id: t, connector_id: "gmail" });
    const live2 = await kit.active({ tenant_id: t, connector_id: "gmail" });
    const other = await kit.register({ tenant_id: t, connector_id: "slack" });
    const seen = new Map<string, OrgWideRowOutcome>();
    const res = await kit.registry.applyToOrg({ tenant_id: t, action: "suspend", reason: "owner_decision", connector_id: "gmail" }, ACTOR, undefined, (id, o) => {
      seen.set(id, o);
      throw new Error("observe_failed");
    });
    expect(res).toEqual({ matched: 2, changed: 2, skipped: 0, failed: 0, unreadable: 0 });
    expect([...seen.entries()].sort()).toEqual([[live1.connection_id, "changed"], [live2.connection_id, "changed"]].sort());
    expect(seen.has(other.connection_id)).toBe(false);
    for (const id of [live1.connection_id, live2.connection_id]) expect((await kit.registry.get(t, id))!.status).toBe("suspended");
    expect((await kit.registry.get(t, other.connection_id))!.status).toBe("pending");
    // uten observe virker alt som før
    const res2 = await kit.registry.applyToOrg({ tenant_id: t, action: "revoke", reason: "offboarding", connector_id: "gmail" }, ACTOR);
    expect(res2).toEqual({ matched: 2, changed: 2, skipped: 0, failed: 0, unreadable: 0 });
  });

  it("R-16: --mode begrenser org-brede handlinger: delegated_user rammer KUN delegerte rader, ikke organisasjonseide eller andre moduser", async () => {
    const t = "tenant-r16";
    await kit.addTenant(t);
    const person = await kit.member(t);
    const orgOwned = await kit.register({ tenant_id: t, connector_id: "slack" });
    const orgOwnedGmail = await kit.register({ tenant_id: t, connector_id: "gmail" });
    const delegated = await kit.register({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE" });
    const none = await kit.registry.applyToOrg({ tenant_id: t, action: "suspend", reason: "owner_decision", mode: "restricted_finance" }, ACTOR);
    expect(none.matched).toBe(0);
    const res = await kit.registry.applyToOrg({ tenant_id: t, action: "suspend", reason: "owner_decision", mode: "delegated_user" }, ACTOR);
    expect(res).toMatchObject({ matched: 1, changed: 1, failed: 0 });
    expect((await kit.registry.get(t, delegated.connection_id))!.status).toBe("suspended");
    expect((await kit.registry.get(t, orgOwned.connection_id))!.status).toBe("pending");
    expect((await kit.registry.get(t, orgOwnedGmail.connection_id))!.status).toBe("pending");
    const res2 = await kit.registry.applyToOrg({ tenant_id: t, action: "revoke", reason: "offboarding", mode: "organization_owned" }, ACTOR);
    expect(res2).toMatchObject({ matched: 2, changed: 2, failed: 0 });
    expect((await kit.registry.get(t, delegated.connection_id))!.status).toBe("suspended");
    expect((await kit.registry.get(t, orgOwned.connection_id))!.status).toBe("revoked");
  });

  it("R-01: en bekreftelse som allerede er konsumert (consumed_at satt) utløper ikke, heller ikke om statusen fortsatt er pending/approved; kun ubrukte og ikke-utførte utløper", async () => {
    const t = "tenant-r01";
    await kit.addTenant(t);
    const owner = await kit.member(t);
    const row = await kit.active({ tenant_id: t, connector_id: "google_calendar", account_label: kit.label() });
    const unused = await confirmation(t, owner, "calendar", "pending");
    const consumedPending = await confirmation(t, owner, "calendar", "pending", { consumed: true });
    const consumedApproved = await confirmation(t, owner, "calendar", "approved", { consumed: true });
    const executedApproved = await confirmation(t, owner, "calendar", "approved", { executed: true });
    const res = await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect(res.dependents).toMatchObject({ confirmations_expired: 1, tools_mapped: true });
    expect(await confStatus(unused)).toBe("expired");
    for (const id of [consumedPending, consumedApproved, executedApproved]) expect(await confStatus(id), id).not.toBe("expired");
  });
});
