import { randomBytes } from "node:crypto";
import type pg from "pg";
import { EMPIRE_GRANT_MAX_ENTITIES } from "@jarvis/empire";
import { withTenantTransaction } from "@jarvis/core";
import { EMPIRE_GRANT_AUDIT_TYPES, auditEmpire, deny, type EmpireServiceDeps } from "./grant-context.ts";
import type { Presenter } from "./grant-presenter.ts";

/**
 * WP-MCE2: eierens empire-sammensetning i hjemtenanten. Historikkrader, aldri sletting; databasen øker `composition_epoch` i samme transaksjon som hver endring, så et utstedt grant slutter å gjelde i samme øyeblikk.
 * Kun tjenesten (etter medlemskapssjekk) legger inn en virksomhet; sammensetningen selv er aldri en kilde til medlemskap eller tilgang.
 */
export interface CompositionEntry {
  readonly entity_id: string;
  readonly added_at: string;
}

export interface Composition {
  readonly empire_id: string;
  readonly composition_epoch: number;
  readonly entries: readonly CompositionEntry[];
}

const newId = (prefix: string): string => `${prefix}_${randomBytes(16).toString("hex")}`;

async function readCompositionOn(client: pg.PoolClient, home: string, personId: string): Promise<Composition | null> {
  const empires = await client.query<{ empire_id: string; composition_epoch: string }>("SELECT empire_id, composition_epoch::bigint AS composition_epoch FROM empires WHERE tenant_id = $1 AND person_id = $2", [home, personId]);
  const empire = empires.rows[0];
  if (empire === undefined) return null;
  const entries = await client.query<{ entity_tenant_id: string; added_at: Date }>(
    "SELECT entity_tenant_id, added_at FROM empire_entities WHERE tenant_id = $1 AND empire_id = $2 AND removed_at IS NULL ORDER BY entity_tenant_id",
    [home, empire.empire_id]
  );
  return {
    empire_id: empire.empire_id,
    composition_epoch: Number(empire.composition_epoch),
    entries: entries.rows.map((row) => ({ entity_id: row.entity_tenant_id, added_at: row.added_at.toISOString() }))
  };
}

/** Eierens empire (eller `null`), med kun de AKTIVE oppføringene. */
export async function readComposition(pool: pg.Pool, home: string, personId: string): Promise<Composition | null> {
  return withTenantTransaction(pool, home, (client) => readCompositionOn(client, home, personId));
}

async function lockEmpire(client: pg.PoolClient, home: string, personId: string): Promise<string | undefined> {
  const result = await client.query<{ empire_id: string }>("SELECT empire_id FROM empires WHERE tenant_id = $1 AND person_id = $2 FOR UPDATE", [home, personId]);
  return result.rows[0]?.empire_id;
}

/** Legger inn en virksomhet (oppretter empiren ved første innmelding). `added: false` = den var allerede med. Kalleren har kontrollert medlemskap og virksomhet. */
export async function insertCompositionEntry(deps: EmpireServiceDeps, presenter: Presenter, entityId: string, taskId: string | undefined): Promise<{ empire_id: string; added: boolean }> {
  const home = deps.home_tenant_id;
  const source = deps.source ?? "api";
  return withTenantTransaction(deps.pool, home, async (client) => {
    await client.query(
      "INSERT INTO empires (empire_id, tenant_id, person_id, source, session_id, task_id) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, person_id) DO NOTHING",
      [newId("emp"), home, presenter.person_id, source, presenter.conversation_id, taskId ?? null]
    );
    const empireId = await lockEmpire(client, home, presenter.person_id);
    if (empireId === undefined) deny("empire_missing");
    const active = await client.query<{ entity_tenant_id: string }>("SELECT entity_tenant_id FROM empire_entities WHERE tenant_id = $1 AND empire_id = $2 AND removed_at IS NULL", [home, empireId]);
    if (active.rows.some((row) => row.entity_tenant_id === entityId)) return { empire_id: empireId, added: false };
    if (active.rows.length >= EMPIRE_GRANT_MAX_ENTITIES) deny("empire_full");
    await client.query(
      "INSERT INTO empire_entities (entry_id, tenant_id, empire_id, entity_tenant_id, added_by, source, session_id, task_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [newId("ent"), home, empireId, entityId, presenter.person_id, source, presenter.conversation_id, taskId ?? null]
    );
    await auditEmpire(client, deps, { person_id: presenter.person_id, session_id: presenter.conversation_id, device_id: presenter.device_id, ...(taskId !== undefined ? { task_id: taskId } : {}) }, {
      type: EMPIRE_GRANT_AUDIT_TYPES.composition_changed,
      decision: "ALLOW",
      reason: "entity_added",
      action: "add_entity",
      payload: { empire_id: empireId, entity_id: entityId }
    });
    return { empire_id: empireId, added: true };
  });
}

/** Fjerner en virksomhet (historikkraden beholdes). */
export async function closeCompositionEntry(deps: EmpireServiceDeps, presenter: Presenter, entityId: string, taskId: string | undefined): Promise<{ empire_id: string }> {
  const home = deps.home_tenant_id;
  return withTenantTransaction(deps.pool, home, async (client) => {
    const empireId = await lockEmpire(client, home, presenter.person_id);
    if (empireId === undefined) deny("empire_missing");
    const result = await client.query(
      "UPDATE empire_entities SET removed_at = clock_timestamp(), removed_by = $4, removed_session_id = $5 WHERE tenant_id = $1 AND empire_id = $2 AND entity_tenant_id = $3 AND removed_at IS NULL",
      [home, empireId, entityId, presenter.person_id, presenter.conversation_id]
    );
    if (result.rowCount !== 1) deny("not_in_empire");
    await auditEmpire(client, deps, { person_id: presenter.person_id, session_id: presenter.conversation_id, device_id: presenter.device_id, ...(taskId !== undefined ? { task_id: taskId } : {}) }, {
      type: EMPIRE_GRANT_AUDIT_TYPES.composition_changed,
      decision: "ALLOW",
      reason: "entity_removed",
      action: "remove_entity",
      payload: { empire_id: empireId, entity_id: entityId }
    });
    return { empire_id: empireId };
  });
}
