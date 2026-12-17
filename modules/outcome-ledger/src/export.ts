import type pg from "pg";
import {
  OUTCOME_EXPORT_KIND,
  OUTCOME_EXPORT_MAX_ROWS,
  OUTCOME_ID_FORMAT,
  OUTCOME_LEDGER_CONTRACT_VERSION,
  OutcomeLedgerExportSchema,
  OutcomeReadScopeSchema,
  type OutcomeLedgerExport,
  type OutcomeReadScope
} from "@jarvis/contracts";
import { scanStructuredForSecrets, writeAudit } from "@jarvis/core";
import { OutcomeLedgerError } from "./errors.ts";
import * as store from "./store.ts";

/**
 * WP-EV11 punkt 6 (b): EIERENS INNSYN. `exportOutcomeLedger(tenant, rom)` gir `{ kind: "jarvis.outcome_ledger_export", contract_version: 1, ... }` med ALLE lagrede rader for ETT (tenant, rom) per kall (aldri flere rom i ett kall), uten påstander
 * (de utledes ved lesing og er ikke lagrede data). Hemmelighetsskanning FØR utlevering: et funn avviser hele utleveringen (`secret_detected`; fail-closed, aldri en stille redigering som endrer id-er). Skanningen går i biter
 * (`SCAN_CHUNK` rader om gangen) fordi skanneren har en øvre grense på antall noder per kall: en stor eksport skal aldri avvises bare fordi den er stor. En lang historikk gir `truncated: true`, aldri en stille avkorting.
 * Eksporten revideres (`outcome_ledger.exported`, kun tellinger). PARTIAL: funksjonen og kontrakten finnes; en HTTP-rute for eieren er DEFERRED.
 */

export interface ExportActor {
  readonly person_id: string;
  readonly session_id?: string | undefined;
}

export interface ExportOptions {
  /** Tak per tabell (standard og øvre grense: `OUTCOME_EXPORT_MAX_ROWS`). Et lavere tak finnes for at avkortingen kan prøves uten tusenvis av rader. */
  readonly max_rows?: number;
}

/** Rader per skann (hver rad er ~30 noder; skannerens grense er 500 000 noder per kall). */
export const SCAN_CHUNK = 200;

function assertNoSecrets(records: readonly unknown[]): void {
  for (let i = 0; i < records.length; i += SCAN_CHUNK) {
    if (scanStructuredForSecrets(records.slice(i, i + SCAN_CHUNK)).findings.length > 0) throw new OutcomeLedgerError("secret_detected");
  }
}

/**
 * Aktøren (person og økt) kommer fra kallerens eget objekt og skrives til revisjonen, så den valideres (ID-formatet, 1-128 tegn) og skannes for hemmeligheter FØR noe leses eller revideres (L3): ugyldig form gir `invalid_input`, token-form `secret_detected`, og
 * ingenting revideres da. Dette er en inndatakontroll, ikke en tilgangskontroll: eksporten har ingen egen autorisasjon (BUILT_UNWIRED, se runbooken), så den som kaller må selv være den autoriserte eieren.
 */
function assertActor(actor: unknown): void {
  if (typeof actor !== "object" || actor === null) throw new OutcomeLedgerError("invalid_input");
  const { person_id, session_id } = actor as { person_id?: unknown; session_id?: unknown };
  const isId = (value: unknown): boolean => typeof value === "string" && OUTCOME_ID_FORMAT.test(value);
  if (!isId(person_id) || (session_id !== undefined && !isId(session_id))) throw new OutcomeLedgerError("invalid_input");
  if (scanStructuredForSecrets({ person_id, session_id }).findings.length > 0) throw new OutcomeLedgerError("secret_detected");
}

export async function exportOutcomeLedger(pool: pg.Pool, rawScope: OutcomeReadScope, actor: ExportActor, options: ExportOptions = {}): Promise<OutcomeLedgerExport> {
  const parsed = OutcomeReadScopeSchema.safeParse(rawScope);
  if (!parsed.success) {
    const space = typeof rawScope === "object" && rawScope !== null ? (rawScope as { memory_space_id?: unknown }).memory_space_id : undefined;
    throw new OutcomeLedgerError(space === "health" || space === "guest" ? "space_not_learnable" : "invalid_input");
  }
  const scope = parsed.data;
  const max = options.max_rows ?? OUTCOME_EXPORT_MAX_ROWS;
  if (!Number.isInteger(max) || max < 1 || max > OUTCOME_EXPORT_MAX_ROWS) throw new OutcomeLedgerError("invalid_input");
  assertActor(actor);
  return store.inScope(pool, scope, async (client) => {
    const cap = max + 1;
    const [ex, de, ac, ob] = await Promise.all([store.allRows(client, scope, "experiments", cap), store.allRows(client, scope, "decisions", cap), store.allRows(client, scope, "actions", cap), store.allRows(client, scope, "observations", cap)]);
    const truncated = [ex, de, ac, ob].some((rows) => rows.length > max);
    const out = OutcomeLedgerExportSchema.parse({
      kind: OUTCOME_EXPORT_KIND,
      contract_version: OUTCOME_LEDGER_CONTRACT_VERSION,
      tenant_id: scope.tenant_id,
      memory_space_id: scope.memory_space_id,
      exported_at: await store.dbNow(client),
      truncated,
      experiments: ex.slice(0, max).map(store.rowMappers.experiment),
      decisions: de.slice(0, max).map(store.rowMappers.decision),
      actions: ac.slice(0, max).map(store.rowMappers.action),
      observations: ob.slice(0, max).map(store.rowMappers.observation)
    });
    assertNoSecrets([{ kind: out.kind, contract_version: out.contract_version, tenant_id: out.tenant_id, memory_space_id: out.memory_space_id, exported_at: out.exported_at, truncated: out.truncated }]);
    assertNoSecrets(out.experiments);
    assertNoSecrets(out.decisions);
    assertNoSecrets(out.actions);
    assertNoSecrets(out.observations);
    await writeAudit(client, { tenant_id: scope.tenant_id, person_id: actor.person_id, ...(actor.session_id !== undefined ? { session_id: actor.session_id } : {}) }, {
      type: "outcome_ledger.exported",
      decision: "allowed",
      tool_id: "outcome_ledger",
      action: "export",
      capability_class: "A",
      payload: { memory_space_id: scope.memory_space_id, experiments: out.experiments.length, decisions: out.decisions.length, actions: out.actions.length, observations: out.observations.length, truncated }
    });
    return out;
  });
}
