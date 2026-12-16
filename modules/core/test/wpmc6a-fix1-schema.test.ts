import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC6a fiksrunde 1 (A-L4, A-L10): DATABASEVAKTENE for tilkoblingsregisteret og leverandørverifiseringen, mot EKTE Postgres.
 *  - L4: hvert statusskifte må ha sin EGEN hendelse i samme transaksjon, og er oppdateringen radens sluttilstand må den siste hendelsen ende i NØYAKTIG den statusen (A -> B, B -> A, A -> B uten tredje hendelse avvises ved commit; 175 og 176).
 *  - L10: «samme transaksjon»-kravet (`txid`), databasens eierskap til hendelsenes tid/`txid`, `verified_at`, fornyelsesgrenser for fristen, uforanderlig delegert person og `passed -> expired` uten tidsendring.
 * Alt er sammensatt ved kjøring; ingen faste verdier som ligner hemmeligheter. Rå SQL kjøres som admin (databasevaktene gjelder også dem).
 */
let kit: ConnectionsKit;
const A = "tenant-a";
let seq = 0;

type Outcome = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string };
const outcome = async (p: Promise<unknown>): Promise<Outcome> => {
  try {
    await p;
    return { ok: true };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { ok: false, code: err.code ?? "?", message: err.message ?? "" };
  }
};
const rejected = (o: Outcome, pattern: RegExp): void => {
  expect(o.ok, "forventet at databasen avviser endringen").toBe(false);
  if (!o.ok) {
    expect(o.code).toBe("23514");
    expect(o.message).toMatch(pattern);
  }
};

/** Hendelsesrad for en tilkobling (rå INSERT; vaktene setter tid og txid). */
const ev = (c: pg.PoolClient, id: string, type: string, from: string | null, to: string, reason: string, tenant = A): Promise<unknown> =>
  c.query("INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [`ev-fix1-${++seq}`, tenant, id, type, from, to, reason, ACTOR]);
const pev = (c: pg.PoolClient, id: string, type: string, from: string | null, to: string, reason: string, tenant = A): Promise<unknown> =>
  c.query("INSERT INTO provider_verification_events (event_id, tenant_id, verification_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [`pev-fix1-${++seq}`, tenant, id, type, from, to, reason, ACTOR]);

const connStatus = async (id: string): Promise<string> => (await kit.registry.get(A, id))!.status;
const provStatus = async (id: string): Promise<string> => (await kit.db.admin.query("SELECT status FROM provider_verifications WHERE verification_id = $1", [id])).rows[0].status as string;
const provEvents = async (id: string): Promise<string[]> =>
  (await kit.db.admin.query("SELECT from_status, to_status, event_type FROM provider_verification_events WHERE verification_id = $1 ORDER BY occurred_at, event_id", [id])).rows.map((r) => `${r.from_status ?? ""}>${r.to_status}:${r.event_type}`);

/** En (tenant, provider)-seeding; returnerer verifiseringen av art `legal` (not_started). */
async function legalVerification(provider: string): Promise<string> {
  await kit.providers.seedForOrganization(A, [provider], ACTOR);
  return (await kit.providers.list(A, { provider })).find((r) => r.kind === "legal")!.verification_id;
}

/** Kjører `sql` i en transaksjon som ALLTID rulles tilbake (kun de umiddelbare vaktene er med; de utsatte hendelseskravene kjører ved commit). */
async function attempt(sql: string, params: unknown[]): Promise<Outcome> {
  const c = await kit.db.admin.connect();
  try {
    await c.query("BEGIN");
    const out = await outcome(c.query(sql, params));
    await c.query("ROLLBACK");
    return out;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-fix1-schema", [A]);
}, 300_000);
afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("L4 (175): hvert statusskifte har sin egen hendelse, og sluttilstanden dekkes av den siste hendelsen", () => {
  it("S10: A -> B (hendelse), B -> A (hendelse), A -> B uten egen hendelse avvises ved commit, og verken raden eller historikken endres", async () => {
    const row = await kit.active();
    const id = row.connection_id;
    const before = await kit.eventSummaries(id, A);
    const out = await outcome(
      kit.txn(async (c) => {
        await c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);
        await ev(c, id, "suspended", "active", "suspended", "owner_decision");
        await c.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [id]);
        await ev(c, id, "resumed", "suspended", "active", "owner_decision");
        await c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);
      })
    );
    rejected(out, /service_connection_status_change_without_event/);
    expect(await connStatus(id)).toBe("active");
    expect(await kit.eventSummaries(id, A)).toEqual(before);
  });

  it("lovlige flerstegs-transaksjoner med nøyaktig én hendelse per endring commit-er: A -> B -> A, og A -> B -> A -> B", async () => {
    const row = await kit.active();
    const id = row.connection_id;
    await kit.txn(async (c) => {
      await c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);
      await ev(c, id, "suspended", "active", "suspended", "owner_decision");
      await c.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [id]);
      await ev(c, id, "resumed", "suspended", "active", "owner_decision");
    });
    expect(await connStatus(id)).toBe("active");
    await kit.txn(async (c) => {
      await c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);
      await ev(c, id, "suspended", "active", "suspended", "incident_suspected");
      await c.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [id]);
      await ev(c, id, "resumed", "suspended", "active", "owner_decision");
      await c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);
      await ev(c, id, "suspended", "active", "suspended", "owner_decision");
    });
    expect(await connStatus(id)).toBe("suspended");
    expect((await kit.eventSummaries(id, A)).slice(-5)).toEqual([
      "active>suspended:suspended:owner_decision", "suspended>active:resumed:owner_decision", "active>suspended:suspended:incident_suspected", "suspended>active:resumed:owner_decision", "active>suspended:suspended:owner_decision"
    ]);
  });

  it("S175-28: en ELDRE hendelse med samme (fra, til) fra en tidligere transaksjon dekker ikke en ny statusendring (ingen ny hendelse -> avvist)", async () => {
    const row = await kit.register({});
    const id = row.connection_id;
    await kit.registry.suspend(A, id, "owner_decision", ACTOR);
    await kit.registry.resume(A, id, "owner_decision", ACTOR);
    expect(await connStatus(id)).toBe("pending");
    const out = await outcome(kit.txn((c) => c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id])));
    rejected(out, /service_connection_status_change_without_event/);
    expect(await connStatus(id)).toBe("pending");
  });

  it("S175-28: to endringer (A -> B -> A) dekket av en ikke-statushendelse og eldre hendelser med samme par avvises: hver endring trenger sin EGEN hendelse i transaksjonen", async () => {
    const row = await kit.active();
    const id = row.connection_id;
    await kit.registry.suspend(A, id, "owner_decision", ACTOR);
    await kit.registry.resume(A, id, "owner_decision", ACTOR);
    const before = await kit.eventSummaries(id, A);
    const out = await outcome(
      kit.txn(async (c) => {
        await c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);
        await c.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [id]);
        // en ikke-statushendelse (active -> active) som siste hendelse: sluttilstanden stemmer, men de to endringene har ingen egne hendelser i DENNE transaksjonen
        await ev(c, id, "verified", "active", "active", "verified");
      })
    );
    rejected(out, /service_connection_status_change_without_event/);
    expect(await kit.eventSummaries(id, A)).toEqual(before);
    expect(await connStatus(id)).toBe("active");
  });

  it("S175-29: en ELDRE linked-hendelse dekker ikke et nytt bytte av secret_ref; bytte uten egen hendelse avvises, med hendelse commit-er", async () => {
    const ref1 = await kit.secretRef(A, "prod", "slack");
    const ref2 = await kit.secretRef(A, "prod", "slack");
    const ref3 = await kit.secretRef(A, "prod", "slack");
    const row = await kit.register({ secret_ref_id: ref1 });
    const id = row.connection_id;
    expect((await kit.registry.link(A, id, ref2, ACTOR)).changed).toBe(true);
    const out = await outcome(kit.txn((c) => c.query("UPDATE service_connections SET secret_ref_id = $2 WHERE connection_id = $1", [id, ref3])));
    rejected(out, /service_connection_link_without_event/);
    expect((await kit.registry.get(A, id))!.secret_ref_id).toBe(ref2);
    await kit.txn(async (c) => {
      await c.query("UPDATE service_connections SET secret_ref_id = $2 WHERE connection_id = $1", [id, ref3]);
      await ev(c, id, "linked", "pending", "pending", "secret_ref_replaced");
    });
    expect((await kit.registry.get(A, id))!.secret_ref_id).toBe(ref3);
  });

  it("S175-31: en eldre «registered»-hendelse (innsatt under replika-rollen uten rad) dekker ikke en registrering i en ny transaksjon: raden uten egen hendelse avvises", async () => {
    const id = `conn_${kit.srefId().slice(5)}`;
    await kit.txn(async (c) => {
      await c.query(
        "INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'registered',NULL,'pending','registered',$4)", [`ev-fix1-orphan-${++seq}`, A, id, ACTOR]
      );
    }, true);
    const out = await outcome(
      kit.txn((c) =>
        c.query(
          `INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, secret_ref_id, scopes, status, data_class, verification_status, created_by)
           VALUES ($1,$2,'prod','organization_owned','slack',$3,NULL,ARRAY[]::text[],'pending','BUSINESS_CONFIDENTIAL','unverified',$4)`,
          [id, A, kit.label(), ACTOR]
        )
      )
    );
    rejected(out, /service_connection_registered_without_event/);
    expect(await kit.registry.get(A, id)).toBeNull();
  });
});

describe("L4 (176): samme regel for leverandørverifiseringen", () => {
  it("S10: pending -> passed (hendelse), passed -> pending (hendelse), pending -> passed uten egen hendelse avvises ved commit", async () => {
    const id = await legalVerification("fix1s10");
    await kit.providers.start(A, id, ACTOR, null);
    const before = await provEvents(id);
    const out = await outcome(
      kit.txn(async (c) => {
        await c.query("UPDATE provider_verifications SET status = 'passed', evidence_ref = 'doc:one' WHERE verification_id = $1", [id]);
        await pev(c, id, "passed", "pending", "passed", "evidence_registered");
        await c.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [id]);
        await pev(c, id, "rerun", "passed", "pending", "owner_decision");
        await c.query("UPDATE provider_verifications SET status = 'passed', evidence_ref = 'doc:two' WHERE verification_id = $1", [id]);
      })
    );
    rejected(out, /provider_verification_status_change_without_event/);
    expect(await provStatus(id)).toBe("pending");
    expect(await provEvents(id)).toEqual(before);
  });

  it("lovlige flerstegs-transaksjoner commit-er (pending -> passed -> pending)", async () => {
    const id = await legalVerification("fix1ok");
    await kit.providers.start(A, id, ACTOR, null);
    await kit.txn(async (c) => {
      await c.query("UPDATE provider_verifications SET status = 'passed', evidence_ref = 'doc:one' WHERE verification_id = $1", [id]);
      await pev(c, id, "passed", "pending", "passed", "evidence_registered");
      await c.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [id]);
      await pev(c, id, "rerun", "passed", "pending", "owner_decision");
    });
    expect(await provStatus(id)).toBe("pending");
    expect((await provEvents(id)).slice(-2)).toEqual(["pending>passed:passed", "passed>pending:rerun"]);
  });

  it("S176-12: en ELDRE hendelse med samme (fra, til) dekker ikke en ny endring (enkelt og sammenslått i én hendelse)", async () => {
    const id = await legalVerification("fix1old");
    await kit.providers.start(A, id, ACTOR, null);
    await kit.providers.fail(A, id, ACTOR, null);
    await kit.providers.rerun(A, "fix1old", "owner_decision", ACTOR, "legal");
    expect(await provStatus(id)).toBe("pending");
    // (a) ingen hendelse i det hele tatt, men en eldre pending -> failed finnes
    const none = await outcome(kit.txn((c) => c.query("UPDATE provider_verifications SET status = 'failed' WHERE verification_id = $1", [id])));
    rejected(none, /provider_verification_status_change_without_event/);
    expect(await provStatus(id)).toBe("pending");
    // (b) historikk som dekker begge parene, deretter to endringer i én transaksjon med KUN én sammenslått hendelse (passed -> failed)
    await kit.providers.pass(A, id, ACTOR, "doc:old1", null);
    await kit.providers.rerun(A, "fix1old", "owner_decision", ACTOR, "legal");
    await kit.providers.fail(A, id, ACTOR, null);
    await kit.providers.rerun(A, "fix1old", "owner_decision", ACTOR, "legal");
    await kit.providers.pass(A, id, ACTOR, "doc:old2", null);
    expect(await provStatus(id)).toBe("passed");
    const before = await provEvents(id);
    const collapsed = await outcome(
      kit.txn(async (c) => {
        await c.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [id]);
        await c.query("UPDATE provider_verifications SET status = 'failed' WHERE verification_id = $1", [id]);
        await pev(c, id, "failed", "passed", "failed", "verification_failed");
      })
    );
    rejected(collapsed, /provider_verification_status_change_without_event/);
    expect(await provStatus(id)).toBe("passed");
    expect(await provEvents(id)).toEqual(before);
  });
});

describe("L10: databasen eier hendelsenes tid/txid, verified_at og fristene", () => {
  it("S175-04/05: klientens occurred_at og txid på en tilkoblingshendelse overstyres av databasen (txid = transaksjonens)", async () => {
    const row = await kit.register({});
    const id = row.connection_id;
    const tx = await kit.txn(async (c) => {
      const t = (await c.query("SELECT txid_current()::text AS t")).rows[0].t as string;
      await c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);
      await c.query(
        "INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor, occurred_at, txid) VALUES ($1,$2,$3,'suspended','pending','suspended','owner_decision',$4,'2000-01-01T00:00:00Z',42)",
        [`ev-fix1-${++seq}`, A, id, ACTOR]
      );
      return t;
    });
    const got = (await kit.db.admin.query("SELECT txid::text AS txid, (now() - occurred_at) < interval '1 minute' AS recent FROM service_connection_events WHERE connection_id = $1 AND event_type = 'suspended'", [id])).rows[0];
    expect(got.txid).toBe(tx);
    expect(got.recent).toBe(true);
  });

  it("S176-18: klientens occurred_at og txid på en leverandørhendelse overstyres av databasen", async () => {
    const id = await legalVerification("fix1pv1");
    const tx = await kit.txn(async (c) => {
      const t = (await c.query("SELECT txid_current()::text AS t")).rows[0].t as string;
      await c.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [id]);
      await c.query(
        "INSERT INTO provider_verification_events (event_id, tenant_id, verification_id, event_type, from_status, to_status, reason_code, actor, occurred_at, txid) VALUES ($1,$2,$3,'started','not_started','pending','started',$4,'2000-01-01T00:00:00Z',42)",
        [`pev-fix1-${++seq}`, A, id, ACTOR]
      );
      return t;
    });
    const got = (await kit.db.admin.query("SELECT txid::text AS txid, (now() - occurred_at) < interval '1 minute' AS recent FROM provider_verification_events WHERE verification_id = $1 AND event_type = 'started'", [id])).rows[0];
    expect(got.txid).toBe(tx);
    expect(got.recent).toBe(true);
  });

  it("S176-10: provider-verified_at er databasens (klientens verdi overstyres), og fristen er begrenset til fremtiden og ti år", async () => {
    const id = await legalVerification("fix1ver");
    await kit.providers.start(A, id, ACTOR, null);
    const bad: Record<string, string> = { "nå minus 1 s": "now() - interval '1 second'", "uendelig": "'infinity'::timestamptz", "ti år + 1 dag": "now() + interval '10 years 1 day'" };
    for (const [name, expr] of Object.entries(bad)) {
      const out = await attempt(`UPDATE provider_verifications SET status = 'passed', evidence_ref = 'doc:x1', expires_at = ${expr} WHERE verification_id = $1`, [id]);
      expect(out.ok, name).toBe(false);
    }
    await kit.txn(async (c) => {
      await c.query("UPDATE provider_verifications SET status = 'passed', evidence_ref = 'doc:x1', verified_at = '2000-01-01T00:00:00Z', expires_at = now() + interval '30 days' WHERE verification_id = $1", [id]);
      await pev(c, id, "passed", "pending", "passed", "evidence_registered");
    });
    const got = (await kit.db.admin.query("SELECT (now() - verified_at) < interval '1 minute' AS recent FROM provider_verifications WHERE verification_id = $1", [id])).rows[0];
    expect(got.recent).toBe(true);
  });

  it("verified_at på en tilkobling er også databasens ved en ny verifisering", async () => {
    const row = await kit.register({});
    const id = row.connection_id;
    await kit.txn(async (c) => {
      await c.query("UPDATE service_connections SET verification_status = 'verified', verified_at = '2000-01-01T00:00:00Z', verification_expires_at = now() + interval '30 days' WHERE connection_id = $1", [id]);
      await ev(c, id, "verified", "pending", "pending", "verified");
    });
    const got = (await kit.db.admin.query("SELECT (now() - verified_at) < interval '1 minute' AS recent FROM service_connections WHERE connection_id = $1", [id])).rows[0];
    expect(got.recent).toBe(true);
  });

  it("S175-19: delegated_person_id er uforanderlig (også for admin), og personen forblir knyttet til raden", async () => {
    const p1 = await kit.member(A);
    const p2 = await kit.member(A);
    const row = await kit.register({ mode: "delegated_user", connector_id: "gmail", delegated_person_id: p1, data_class: "PRIVATE" });
    const out = await outcome(kit.txn((c) => c.query("UPDATE service_connections SET delegated_person_id = $2 WHERE connection_id = $1", [row.connection_id, p2])));
    rejected(out, /service_connection_registration_is_immutable/);
    expect((await kit.registry.get(A, row.connection_id))!.delegated_person_id).toBe(p1);
  });

  it("S175-25/26: fornyelse av fristen på en allerede verifisert tilkobling: fortid, ti år + 1 dag og uendelig avvises; ni år godtas", async () => {
    const row = await kit.register({});
    const id = row.connection_id;
    await kit.registry.recordVerification(A, id, { outcome: "verified", expires_at: new Date(Date.now() + 3_600_000) }, ACTOR);
    const bad: Record<string, string> = { fortid: "now() - interval '1 hour'", "ti år + 1 dag": "now() + interval '10 years' + interval '1 day'", uendelig: "'infinity'::timestamptz" };
    for (const [name, expr] of Object.entries(bad)) {
      const out = await attempt(`UPDATE service_connections SET verification_expires_at = ${expr} WHERE connection_id = $1`, [id]);
      expect(out.ok, name).toBe(false);
      if (!out.ok) expect(out.message, name).toMatch(/service_connection_verification_expiry_invalid/);
    }
    expect((await attempt("UPDATE service_connections SET verification_expires_at = now() + interval '9 years' WHERE connection_id = $1", [id])).ok).toBe(true);
  });

  it("S176-19: passed -> expired kan ikke endre verified_at eller expires_at; uendret tid godtas", async () => {
    const id = await legalVerification("fix1exp");
    await kit.providers.start(A, id, ACTOR, null);
    await kit.providers.pass(A, id, ACTOR, "doc:exp1", new Date(Date.now() + 3_600_000));
    const changedExpiry = await attempt("UPDATE provider_verifications SET status = 'expired', expires_at = now() + interval '2 days' WHERE verification_id = $1", [id]);
    const changedVerified = await attempt("UPDATE provider_verifications SET status = 'expired', verified_at = now() - interval '5 days' WHERE verification_id = $1", [id]);
    expect(changedExpiry.ok).toBe(false);
    expect(changedVerified.ok).toBe(false);
    if (!changedExpiry.ok) expect(changedExpiry.message).toMatch(/provider_verification_times_are_db_owned/);
    if (!changedVerified.ok) expect(changedVerified.message).toMatch(/provider_verification_times_are_db_owned/);
    expect((await attempt("UPDATE provider_verifications SET status = 'expired' WHERE verification_id = $1", [id])).ok).toBe(true);
  });
});
