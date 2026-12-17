import { describe, expect, it } from "vitest";
import type pg from "pg";
import { KillSwitch, OwnerControls, existsControlState } from "@jarvis/policy";

/**
 * WP-SECFIX3 fix1 F11: «er noen ref i gruppen tilbakekalt?» er EN lesing, uansett gruppestørrelse. Uten databasen: en pool som tar opp hver spørring. Samme semantikk som per-ref-lesingen
 * (en rad = tilbakekalt, en feil forplanter seg, uten pool brukes den rene lesingen); mot ekte Postgres og gatewayen: `modules/tool-gateway/test/wpsecfix3-revocation-queries.test.ts`.
 */
interface Call { sql: string; params: unknown[] }

function stubPool(options: { rows?: unknown[]; error?: Error } = {}): { pool: pg.Pool; calls: Call[] } {
  const calls: Call[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (options.error !== undefined) throw options.error;
      return { rows: options.rows ?? [] };
    }
  } as unknown as pg.Pool;
  return { pool, calls };
}

const flat = (sql: string): string => sql.replace(/\s+/g, " ").trim();

describe("existsControlState: en spørring for et helt sett mål", () => {
  it("en tom liste gir false uten å spørre databasen", async () => {
    const { pool, calls } = stubPool({ rows: [{ "?column?": 1 }] });
    expect(await existsControlState(pool, "credential_revocation", [])).toBe(false);
    expect(calls).toEqual([]);
  });

  it("ett mål og seks mål gir hver nøyaktig EN spørring: art og målene som parametere, `= ANY`, aldri en spørring per mål", async () => {
    for (const targets of [["JARVIS_A_TOKEN"], ["R1", "R2", "R3", "R4", "R5", "R6"]]) {
      const { pool, calls } = stubPool();
      await existsControlState(pool, "credential_revocation", targets);
      expect(calls, `${targets.length} mål`).toHaveLength(1);
      expect(calls[0]?.params).toEqual(["credential_revocation", targets]);
      const sql = flat(calls[0]?.sql ?? "");
      expect(sql).toContain("FROM owner_control_state");
      expect(sql).toContain("control_kind = $1");
      expect(sql).toContain("control_target = ANY($2");
      expect(sql).toContain("LIMIT 1"); // en rad er nok til å si «tilbakekalt»: ingen grunn til å hente flere
    }
  });

  it("en rad betyr true og ingen rad betyr false", async () => {
    expect(await existsControlState(stubPool({ rows: [{ "?column?": 1 }] }).pool, "credential_revocation", ["R1", "R2"])).toBe(true);
    expect(await existsControlState(stubPool({ rows: [] }).pool, "credential_revocation", ["R1", "R2"])).toBe(false);
  });

  it("en databasefeil forplanter seg (kalleren feiler lukket), og målene kopieres (kalleren kan ikke endre listen under spørringen)", async () => {
    const boom = new Error("db nede");
    await expect(existsControlState(stubPool({ error: boom }).pool, "credential_revocation", ["R1"])).rejects.toBe(boom);
    const { pool, calls } = stubPool();
    const targets = ["R1", "R2"];
    await existsControlState(pool, "credential_revocation", targets);
    expect(calls[0]?.params[1]).not.toBe(targets);
    expect(calls[0]?.params[1]).toEqual(targets);
  });
});

describe("OwnerControls.isAnyRevokedDurable", () => {
  it("med pool: EN spørring mot tilbakekallingsraden for hele gruppen, uten å lese det synkrone minnet", async () => {
    const { pool, calls } = stubPool({ rows: [] });
    const controls = new OwnerControls(new KillSwitch(), pool);
    controls.revokeCredential("R2"); // kun i minnet: databasen er sannhetskilden når en pool er gitt
    expect(await controls.isAnyRevokedDurable(["R1", "R2", "R3"])).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual(["credential_revocation", ["R1", "R2", "R3"]]);
  });

  it("med pool: en rad gir true, en tom liste gir false uten spørring, og en databasefeil forplanter seg", async () => {
    const hit = stubPool({ rows: [{ "?column?": 1 }] });
    expect(await new OwnerControls(new KillSwitch(), hit.pool).isAnyRevokedDurable(["R1", "R2"])).toBe(true);
    const none = stubPool({ rows: [{ "?column?": 1 }] });
    expect(await new OwnerControls(new KillSwitch(), none.pool).isAnyRevokedDurable([])).toBe(false);
    expect(none.calls).toEqual([]);
    const boom = new Error("db nede");
    await expect(new OwnerControls(new KillSwitch(), stubPool({ error: boom }).pool).isAnyRevokedDurable(["R1"])).rejects.toBe(boom);
  });

  it("uten pool: den rene synkrone lesingen (sann når NOEN er tilbakekalt i minnet), tom liste gir false", async () => {
    const controls = new OwnerControls(new KillSwitch());
    expect(await controls.isAnyRevokedDurable(["R1", "R2", "R3"])).toBe(false);
    controls.revokeCredential("R3");
    expect(await controls.isAnyRevokedDurable(["R1", "R2", "R3"])).toBe(true);
    expect(await controls.isAnyRevokedDurable(["R1", "R2"])).toBe(false);
    expect(await controls.isAnyRevokedDurable([])).toBe(false);
    controls.restoreCredential("R3");
    expect(await controls.isAnyRevokedDurable(["R1", "R2", "R3"])).toBe(false);
  });

  it("per-ref-lesingen er uendret: `isRevokedDurable` spør fortsatt om EN ref", async () => {
    const { pool, calls } = stubPool({ rows: [{ control_kind: "credential_revocation", control_target: "R1", reason: "", actor_person_id: null, changed_at: "" }] });
    expect(await new OwnerControls(new KillSwitch(), pool).isRevokedDurable("R1")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual(["credential_revocation", "R1"]);
  });
});
