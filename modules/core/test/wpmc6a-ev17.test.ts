import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionRow } from "@jarvis/contracts";
import { EV17_CONNECTION_MAX_ROWS, PgConnectionStatusSource, measureConnectionStatuses, type ConnectionInvalidReport } from "../src/index.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";
import { connectionRow } from "./support/connections-fakes.ts";

/**
 * WP-MC6a (K7, CN5): kilden EV-17 leser tilkoblingsstatus fra (`measureConnectionStatuses` rent, `PgConnectionStatusSource` mot ekte Postgres med RUNTIME-rollen). SAMME register som Connections Center; ingen egen rotator. Uten rader ingen måling (EV-17 er uendret);
 * kun registrerte rader i prosessens miljø og kontekstens tenant måles; den VERSTE raden i bruk vinner; en bevisst suspendert tilkobling er eierens eget valg (ikke en feil); en rad som ikke lar seg tolke hoppes over og meldes.
 */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const subj = (connector: string, ref = connector): { ref: string; connector_id: string } => ({ ref, connector_id: connector });
const row = (over: Partial<ConnectionRow> = {}): ConnectionRow => connectionRow({ connector_id: "slack", ...over });

describe("A: den rene sammenslåingen", () => {
  it("ingen rader (eller ingen rad for connectoren) gir ingen måling: EV-17 er uendret for connectoren; tom inndata gir tomt kart", () => {
    expect(measureConnectionStatuses([], [subj("slack")], NOW).size).toBe(0);
    expect(measureConnectionStatuses([row({ connector_id: "gmail", status: "degraded" })], [subj("slack")], NOW).size).toBe(0);
    expect(measureConnectionStatuses([row({ status: "degraded" })], [], NOW).size).toBe(0);
    expect(measureConnectionStatuses([row()], [subj("slack")], NOW).size).toBe(0);
  });

  it("avviklede rader teller ikke; kun tilbakekalt uten noe i bruk eller suspendert = revoked_without_replacement; en suspendert rad er eierens eget valg (ingen måling)", () => {
    expect(measureConnectionStatuses([row({ status: "retired" }), row({ status: "retired" })], [subj("slack")], NOW).size).toBe(0);
    expect(measureConnectionStatuses([row({ status: "revoked" })], [subj("slack")], NOW).get("slack")).toEqual({ ref: "slack", measure: "revoked_without_replacement", connections: 1 });
    expect(measureConnectionStatuses([row({ status: "revoked" }), row({ status: "retired" })], [subj("slack")], NOW).get("slack")).toEqual({ ref: "slack", measure: "revoked_without_replacement", connections: 1 });
    expect(measureConnectionStatuses([row({ status: "revoked" }), row({ status: "suspended" })], [subj("slack")], NOW).size).toBe(0);
    expect(measureConnectionStatuses([row({ status: "suspended" })], [subj("slack")], NOW).size).toBe(0);
    // en erstatning i bruk: målingen følger raden i bruk, ikke den tilbakekalte
    expect(measureConnectionStatuses([row({ status: "revoked" }), row({ status: "active" })], [subj("slack")], NOW).size).toBe(0);
    expect(measureConnectionStatuses([row({ status: "revoked" }), row({ status: "pending", verification_status: "unverified", verified_at: null })], [subj("slack")], NOW).size).toBe(0);
  });

  it("den VERSTE raden i bruk vinner: utløpt verifisering (status eller passert frist) > mislykket > degradert; pending teller som i bruk", () => {
    const expiredByStatus = row({ verification_status: "expired" });
    const expiredByTime = row({ verification_status: "verified", verification_expires_at: new Date(NOW.getTime() - DAY).toISOString() });
    const failed = row({ verification_status: "failed", verified_at: null, status: "degraded" });
    const degraded = row({ status: "degraded" });
    const futureOk = row({ verification_status: "verified", verification_expires_at: new Date(NOW.getTime() + DAY).toISOString() });
    const m = (rows: ConnectionRow[]): string | undefined => measureConnectionStatuses(rows, [subj("slack")], NOW).get("slack")?.measure;
    expect(m([degraded, failed, expiredByStatus])).toBe("verification_expired");
    expect(m([degraded, failed, expiredByTime])).toBe("verification_expired");
    expect(m([degraded, failed])).toBe("verification_failed");
    expect(m([degraded])).toBe("degraded");
    expect(m([futureOk])).toBeUndefined();
    expect(m([row({ status: "pending", verification_status: "failed", verified_at: null })])).toBe("verification_failed");
    expect(measureConnectionStatuses([degraded, row(), row({ status: "retired" })], [subj("slack")], NOW).get("slack")!.connections).toBe(2);
  });

  it("flere connectorer og refs i samme kall måles hver for seg; en annen connectors rad påvirker aldri; ref og connector_id kan være ulike", () => {
    const out = measureConnectionStatuses(
      [row({ connector_id: "slack", status: "degraded" }), row({ connector_id: "gmail", verification_status: "failed", verified_at: null }), row({ connector_id: "stripe", mode: "restricted_finance", data_class: "SECRET_RESTRICTED" })],
      [subj("slack", "slack_ref"), subj("gmail"), subj("stripe"), subj("openai")], NOW
    );
    expect([...out.keys()].sort()).toEqual(["gmail", "slack_ref"]);
    expect(out.get("slack_ref")).toEqual({ ref: "slack_ref", measure: "degraded", connections: 1 });
    expect(out.get("gmail")!.measure).toBe("verification_failed");
  });

  it("ugyldig now gir RangeError, og inndata muteres aldri; en forgiftet frist (1970) er utløpt", () => {
    expect(() => measureConnectionStatuses([row()], [subj("slack")], new Date("invalid"))).toThrow(RangeError);
    const rows = Object.freeze([Object.freeze(row({ verification_expires_at: "1970-01-01T00:00:00.000Z" }))]);
    const subjects = Object.freeze([Object.freeze(subj("slack"))]);
    expect(measureConnectionStatuses(rows, subjects, NOW).get("slack")!.measure).toBe("verification_expired");
  });
});

describe("B: kilden mot ekte Postgres (runtime-rollen)", () => {
  let kit: ConnectionsKit;
  const invalid: ConnectionInvalidReport[] = [];
  let source: PgConnectionStatusSource;
  let staging: PgConnectionStatusSource;
  let tenantSeq = 0;
  const fresh = async (): Promise<string> => {
    const t = `tenant-e${++tenantSeq}`;
    await kit.addTenant(t);
    return t;
  };

  beforeAll(async () => {
    kit = await ConnectionsKit.start("mc6a-ev17", []);
    source = new PgConnectionStatusSource(kit.db.app, { environment: "prod", onInvalid: (r) => void invalid.push(r) });
    staging = new PgConnectionStatusSource(kit.db.app, { environment: "staging" });
  }, 240_000);

  afterAll(async () => {
    await kit?.stop();
  }, 120_000);

  it("uten registrerte rader: tomt svar (ingen måling); tom subjektliste gjør ingen spørring; måling følger registeret", async () => {
    const t = await fresh();
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: NOW })).size).toBe(0);
    expect((await source.measure({ tenant_id: t, subjects: [], now: NOW })).size).toBe(0);
    const row = await kit.active({ tenant_id: t });
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).size).toBe(0);
    await kit.registry.recordVerification(t, row.connection_id, { outcome: "failed" }, ACTOR);
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).get("slack")).toEqual({ ref: "slack", measure: "verification_failed", connections: 1 });
    await kit.registry.recordVerification(t, row.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await kit.registry.markRecovered(t, row.connection_id, ACTOR);
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).size).toBe(0);
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).get("slack")!.measure).toBe("revoked_without_replacement");
    await kit.registry.retire(t, row.connection_id, "owner_decision", ACTOR);
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).size).toBe(0);
  });

  it("tenant- og miljøisolasjon: en annen tenants rad og et annet miljø måles aldri", async () => {
    const t1 = await fresh();
    const t2 = await fresh();
    const bad = await kit.active({ tenant_id: t2 });
    await kit.registry.markDegraded(t2, bad.connection_id, "rotation_overdue", ACTOR);
    const stg = await kit.active({ tenant_id: t1, environment: "staging" });
    await kit.registry.markDegraded(t1, stg.connection_id, "rotation_overdue", ACTOR);
    expect((await source.measure({ tenant_id: t1, subjects: [subj("slack")], now: new Date() })).size).toBe(0);
    expect((await source.measure({ tenant_id: t2, subjects: [subj("slack")], now: new Date() })).get("slack")!.measure).toBe("degraded");
    expect((await staging.measure({ tenant_id: t1, subjects: [subj("slack")], now: new Date() })).get("slack")!.measure).toBe("degraded");
    expect((await staging.measure({ tenant_id: t2, subjects: [subj("slack")], now: new Date() })).size).toBe(0);
  });

  it("utløpt verifisering etter fristen måles som verification_expired; en suspendert rad er ikke en feil", async () => {
    const t = await fresh();
    const row = await kit.active({ tenant_id: t });
    await kit.registry.recordVerification(t, row.connection_id, { outcome: "verified", expires_at: new Date(Date.now() + 5 * DAY) }, ACTOR);
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).size).toBe(0);
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date(Date.now() + 6 * DAY) })).get("slack")!.measure).toBe("verification_expired");
    await kit.registry.suspend(t, row.connection_id, "owner_decision", ACTOR);
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date(Date.now() + 6 * DAY) })).size).toBe(0);
  });

  it("en rad som ikke lar seg tolke hoppes over og meldes (kun id og art); de lesbare radene måles; en forgiftet frist leses som utløpt", async () => {
    const t = await fresh();
    const good = await kit.active({ tenant_id: t });
    const bad = await kit.active({ tenant_id: t });
    await kit.poison(bad.connection_id, "created_at = 'infinity'");
    invalid.length = 0;
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).size).toBe(0);
    expect(invalid).toEqual([{ connection_id: bad.connection_id, kind: "row_invalid", columns: [] }]);
    await kit.poison(good.connection_id, "verification_expires_at = 'infinity'");
    invalid.length = 0;
    expect((await source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).get("slack")).toEqual({ ref: "slack", measure: "verification_expired", connections: 1 });
    expect(invalid).toHaveLength(2);
    expect(invalid).toEqual(expect.arrayContaining([{ connection_id: good.connection_id, kind: "time_invalid", columns: ["verification_expires_at"] }, { connection_id: bad.connection_id, kind: "row_invalid", columns: [] }]));
  });

  it(`et tak på ${EV17_CONNECTION_MAX_ROWS} rader: overskridelsen er en FEIL (ukjent), aldri en stille avkorting`, async () => {
    const t = await fresh();
    await kit.txn(async (cl) => {
      await cl.query(
        `INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, scopes, status, data_class, verification_status, created_by)
         SELECT 'conn_' || translate(lpad(g::text, 26, '0'), '0123456789', 'abcdefghij'), $1, 'prod', 'organization_owned', 'slack', 'bulk_' || g, '{}', 'pending', 'BUSINESS_CONFIDENTIAL', 'unverified', 'system:test'
           FROM generate_series(1, $2::int) g`,
        [t, EV17_CONNECTION_MAX_ROWS + 1]
      );
    }, true);
    await expect(source.measure({ tenant_id: t, subjects: [subj("slack")], now: new Date() })).rejects.toThrow("ev17_connection_too_many_rows");
  }, 120_000);
});
