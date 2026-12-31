import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { LEDGER_EXECUTED_AT_TOKEN_SQL, ledgerStateTag, resolveLedgerEntry, type ResolveLedgerDeps, type ResolveLedgerInput, type ResolveLedgerResult } from "../../src/ledger-reconcile.ts";

/** Velformet merkelapp som aldri stemmer med en rad: for tester der avvisningen skal komme FØR radens tilstand leses (eier, nøkkel, avgjørelse, bekreftelse) eller raden ikke finnes. */
export const NO_STATE_TAG = "0".repeat(32);

/** Merkelappen køen ville gitt for raden SLIK DEN ER NÅ (samme utregning, med full mikrosekundpresisjon fra databasen). En rad som ikke finnes, får `NO_STATE_TAG`. */
export async function currentStateTag(admin: pg.Pool, tenantId: string, key: string): Promise<string> {
  const row = (await admin.query<{ status: string; postcondition_reason: string | null; executed_at_token: string }>(
    `SELECT status, postcondition_reason, ${LEDGER_EXECUTED_AT_TOKEN_SQL} AS executed_at_token FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2`,
    [tenantId, key]
  )).rows[0];
  return row === undefined ? NO_STATE_TAG : ledgerStateTag({ idempotency_key: key, ...row });
}

/** Testens «eieren så raden akkurat nå»: henter merkelappen fra databasen (når testen ikke oppgir en selv) og avgjør. Gamle og manglende merkelapper dekkes i `wpledgerh1-state-tag-db.test.ts`. */
export async function resolveNow(
  admin: pg.Pool, deps: ResolveLedgerDeps, identity: IdentityContext, input: Omit<ResolveLedgerInput, "state_tag"> & { state_tag?: string }
): Promise<ResolveLedgerResult> {
  const key: unknown = input.idempotency_key;
  // Postgres kan ikke bære NUL i en tekstverdi: slike nøkler avvises uansett før databasen, så en hvilken som helst velformet merkelapp duger.
  const stateTag = input.state_tag ?? (typeof key === "string" && key !== "" && !key.includes("\u0000") ? await currentStateTag(admin, identity.tenant_id, key) : NO_STATE_TAG);
  return resolveLedgerEntry(deps, identity, { ...input, state_tag: stateTag });
}
